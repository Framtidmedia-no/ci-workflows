# ci-workflows

Felles, gjenbrukbare GitHub Actions-workflows for Framtidmedia-no, Gange-Rolv-AS og frlund3.
Repoet er **offentlig** fordi reusable workflows må være det for å kalles på tvers av organisasjoner.
`renovate-config` er privat, så `renovate.json` her er frittstående og arver ikke preseten (#31).

## lint-gate.yml — Lint-port

To porter, ingen per-repo-konfig å vedlikeholde:

1. **Endrede filer:** ESLint på filene PR-en rører. Feil der blokkerer merge — ny kode er alltid ren,
   og etterslepet ryddes der man jobber.
2. **Terskel mot base:** totalt antall ESLint-feil på PR-en må ikke være høyere enn på base-branchen.
   Terskelen er alltid «dagens nivå» og ratchet-er seg ned av seg selv.

Kall fra et repo (`.github/workflows/lint-port.yml`):

```yaml
name: Lint-port
on:
  pull_request:
jobs:
  lint-port:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/lint-gate.yml@main
```

**Advarsler (opt-in, `maks-advarsler`):** uten input telles ikke advarsler, slik at repoer som ikke har meldt seg på
oppfører seg som før (også de som kaller `@main`). Med `maks-advarsler: '0'` blir advarsler en del av porten: Port 1 kjører
`--max-warnings 0` på endrede filer, og Port 2 ratchet-er antall advarsler på hele repoet mot base på samme måte som feil.
Et repo med gamle advarsler felles dermed ikke av dem, bare av nye. Tallet er maks advarsler i endrede filer.

```yaml
    uses: Framtidmedia-no/ci-workflows/.github/workflows/lint-gate.yml@<sha>
    with:
      maks-advarsler: '0'
```

Valgfrie `with:`-inputs: `maks-advarsler` (default tom = av), `node-version` (default 24, brukes bare uten `.nvmrc`), `pnpm-version`
(default 11, brukes bare uten `packageManager`), `eslint-args` (default `.`), `typecheck: true`
(+ `typecheck-command`) for repoer uten egen CI.

Pakkebehandler oppdages fra lockfila. Repoer uten ESLint installert får en notice og porten hopper over.
Krasjer ESLint på PR-en (ugyldig config, manglende plugin) feiler porten — det er en reell feil.

### Aikido Safe Chain — malware-sperre ved install (`safe-chain`, standard på)

`lint-gate.yml` og `sentry-agent.yml` (jobbene `fiks` og `bevis`) installerer
[Aikido Safe Chain](https://github.com/AikidoSec/safe-chain) før `pnpm install`/`npm ci`/`yarn install`. Det erstatter
Socket sitt malware-vern, sammen med Renovate sin `minimumReleaseAge: 3 days`.

- **Hva det gjør:** `npm`, `npx`, `pnpm` og `yarn` går via en lokal proxy som sjekker hver pakke (også transitive) mot
  Aikidos malware-liste. Treff stopper installen (block, ikke prompt) og jobben blir rød. I tillegg stoppes
  pakkeversjoner som er **yngre enn 48 timer**, også når de står i lockfila.
- **Låst:** eksakt versjon (`SAFECHAIN_VERSION`) og sjekksum for install-skriptet (`SAFECHAIN_INSTALLER_SHA256`) står
  øverst i begge workflowene. Skriptet verifiserer binæren mot sjekksummer bakt inn i releasen. Ingen ny action:
  bare `run`-steg, så org-allowlisten for Actions er uendret.
- **Rekkefølge:** steget ligger etter `setup-node`/`pnpm/action-setup`, fordi `GITHUB_PATH` legges foran PATH i
  rekkefølge. Install-steget i lint-gate sjekker at pakkebehandleren faktisk er Safe Chain-shimen og stopper ellers.
- **Egne runnere:** installeres i `$RUNNER_TEMP/safe-chain` (ryddes per jobb), ikke i `$HOME`, så en gammel
  installasjon på en ikke-ephemeral runner aldri gjør at shimsene mangler i PATH.
- **Feil i nedlasting eller sjekksum gir rød jobb**, aldri en ubeskyttet install.
- **Slå av midlertidig** (f.eks. når GitHub-releases eller Aikido er nede):

  ```yaml
      uses: Framtidmedia-no/ci-workflows/.github/workflows/lint-gate.yml@<sha>
      with:
        safe-chain: false
  ```

- **Bevis:** jobben `safe-chain` i `selvtest.yml` (`tests/safe-chain.test.sh`) kjører steget og viser at Aikidos
  testpakke `safe-chain-test` stoppes for både npm og pnpm, mens en vanlig pakke installeres.
- **Ny versjon:** hent sjekksummen for `install-safe-chain.sh` fra Safe Chain-README-en for releasen, oppdater begge
  workflowene (testen feiler hvis de er ulike) og la selvtesten bevise at blokkeringen fortsatt virker.

## sikkerhet.yml — hemmeligheter og avhengighetsvarsler (FRA-1753)

Basis-nivået i sikkerhetsstandarden. Tre jobber:

1. **gitleaks** (CLI, låst versjon med verifisert sjekksum, ikke `gitleaks-action` som krever lisens for org). Skanner bare
   commits i PR-området (`base..HEAD`), så gammel historikk gjør ikke nye PR-er røde. Offentlige klientnøkler
   (`NEXT_PUBLIC_*`/`VITE_*`/`EXPO_PUBLIC_*`, anon-nøkler, `sb_publishable_*`, Sentry DSN, Stripe publishable) gir ikke falsk
   positiv; `service_role`-nøkler og andre hemmeligheter stopper PR-en.
2. **audit** (`pnpm audit`/`npm audit`, high og over) som advarsel. `fail-on-audit: true` gjør den til feil.
   Samme jobb har steget **Lockfiler henter bare fra npm-registeret**, som alltid er rødt ved treff (se under).
3. **osv** (FRA-1812/GR-1732): `osv-scanner` (CLI, låst versjon med verifisert sjekksum) mot `package-lock.json`,
   `pnpm-lock.yaml` og `yarn.lock`, altså konkrete versjoner og ikke versjonsområder. I en PR (og merge queue) sammenlignes
   HEAD mot basen, og bare sårbarheter PR-en **introduserer** rapporteres som `::warning` (pakke, antall, høyeste CVSS, id-er).
   Eksisterende sårbarheter rapporteres ikke og kan aldri gjøre en urelatert PR rød. Ved `push` og andre hendelser varsles alt,
   men jobben feiler aldri. `fail-on-osv: true` gjør **nye** funn med CVSS 7.0+ (HIGH/CRITICAL) til feil; standard er av
   (varsle-modus). Funn uten CVSS-score teller som advarsel. Feilhåndtering som for gitleaks: feil sjekksum gir rødt, mens
   nedlastingsfeil og nettfeil mot osv.dev gir advarsel og hopp over. En lockfil som ikke lar seg lese (ødelagt) er ikke en nettfeil:
   med `fail-on-osv` stopper den PR-en, og funn i de andre lockfilene teller likevel. `osv` kommer i tillegg til `audit` (npm/pnpm bruker
   GitHubs advisory-database, OSV dekker flere kilder); `audit` vurderes fjernet når OSV har gått stabilt.

Feilhåndtering er bevisst asymmetrisk: funn, ugyldig konfig og krasj gir rødt; **feil sjekksum gir rødt** (aldri fail-open mot en
manipulert binær); en nedlasting som feiler pga. nett gir advarsel og hopper over, ellers kunne et nettverkshikk låse alle merger.

Repoets egen `.gitleaks.toml` er valgfri og kjedes inn for repo-spesifikke unntak. Den **må** ha `[extend] useDefault = true`,
ellers feiler jobben (ellers ville skanningen stille mistet alle standardregler).

```yaml
name: Sikkerhet
on:
  pull_request:
  push:
    branches: [main, dev]
jobs:
  sikkerhet:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@<sha>
    permissions:
      contents: read
```

Valgfrie inputs: `runs-on` (JSON, f.eks. output fra `velg-runner.yml`), `gitleaks-config`, `fail-on-audit`, `fail-on-osv`,
`full-historikk` (standard av, FRA-1765): skanner alle brancher og tagger i stedet for PR-området og hopper over audit.
Kall den fra en egen planlagt workflow (ukentlig); funn i gammel historikk gjør ikke vanlige PR-er røde.

```yaml
name: Hemmeligheter (full historikk)
on:
  schedule: [{ cron: '17 4 * * 1' }]
  workflow_dispatch:
jobs:
  historikk:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@<sha>
    with: { full-historikk: true }
    permissions: { contents: read }
``` Selvtest:
`bash tests/sikkerhet.test.sh` (lokalt med `GITLEAKS_BIN=...`, i CI også nedlasting og sjekksum).
Oppgradering av gitleaks: ny versjon + begge sjekksummer i `env:`, kjør selvtesten.
Oppgradering av osv-scanner: ny `OSV_VERSION` + begge sjekksummer fra `osv-scanner_SHA256SUMS` i releasen, kjør selvtesten (lokalt med `OSV_BIN=...`).
`full-historikk` hopper over både `audit` og `osv` (og dermed lockfil-sjekken).

### Lockfiler henter bare fra npm-registeret

Kompenserende kontroll for `npmrc: "allow-remote=all"` i `renovate-config` (npm 12 avviser ellers
`@tailwindcss/oxide-wasm32-wasi` med `EALLOWREMOTE`). Renovate auto-merger minor og patch, så en lockfil som henter en tarball
fra en vilkårlig URL skal ikke kunne gli gjennom. Steget ligger i `audit`-jobben i `sikkerhet.yml` og kjøres derfor i alle repoer
som kaller den, også via den påkrevde `krav-sikkerhet` fra `ci-krav`. Ingen input trengs.

- Logikken er ett node-script i workflowen, så den følger SHA-en kallerne pinner. Parserne er ekte biblioteker: `JSON.parse`,
  `yaml@2.9.1` (strengt: `uniqueKeys`, `merge: false`, `maxAliasCount: 0`, feil og advarsler gir rødt) og `ini@5.0.0`
  (samme som npm bruker). De installeres i jobben med `npm ci --ignore-scripts` fra en innebygd lockfil med sha512-integritet.
  Feiler installasjonen, er steget rødt. Alt er **fail closed**: fil som ikke kan parses, enslig CR, YAML-alias, -anker,
  -tagger, merge-nøkler (`<<`), ikke-skalare nøkler og ukjent struktur gir rødt.
- Sjekker filer sporet av git (ikke under `node_modules/`):
  - `package-lock.json`/`npm-shrinkwrap.json`: alle `packages.*.resolved`, og nestede `dependencies.*.resolved` (v1).
  - `pnpm-lock.yaml` (alle dokumenter): hver `packages.<pakke>.resolution`. OK er bare: kun `integrity`, `tarball` som er
    hvitelistet eller `file:`/`link:`, eller lokal `{directory, type: directory}`. Git (`repo`/`commit`/`type: git`),
    ukjente nøkler og manglende resolution gir rødt.
  - `.npmrc`/`.pnpmrc` (via `ini`): `registry`, `@scope:registry` og `replace-registry-host` (`npmjs`/`never`/`always` eller
    hvitelistet vert). Nøkler normaliseres (bare a-z, 0-9, `@`, `:`) før sjekken. Nøkler med `${…}` (npm ekspanderer dem), andre nøkler som
    nevner «registr» og registerinnstillinger i ini-seksjoner gir rødt. `//vert/:…`
    (auth) og `allow-remote=all` påvirkes ikke.
  - `package.json`: samme regler for nøklene i `publishConfig` og `pnpm`.
  - `pnpm-workspace.yaml`: samme regler for toppnivånøklene (`registry`, `registries`, `replaceRegistryHost`).
- Tillatt: `https://registry.npmjs.org/`, `https://cdn.sheetjs.com/` (xlsx), lokale `file:`/`link:`, workspace-lenker
  (`link: true` med relativ sti) og oppføringer uten `resolved`. Alt annet, også `http://`, `git+ssh://`, `${MILJØVARIABEL}` og
  `https://registry.npmjs.org.evil.com/`, gir rødt med pakke/innstilling og URL i feilmeldingen.
- **Hviteliste per repo:** `.github/lockfile-allowed-hosts.txt`, én URL-prefiks per linje, `#` er kommentar. Formen må være
  `https://vert/` (https, `/` rett etter verten, ingen `@` eller jokertegn), ellers feiler steget. Filen endres i en vanlig PR og
  bør gjennomgås som en sikkerhetsendring.

```text
# .github/lockfile-allowed-hosts.txt
https://npm.intern.example.no/
```

Selvtest: `bash tests/lockfil-register.test.sh` (fixtures i `tests/fixtures/lockfil-register/`, trenger nett for `npm ci`).
Oppgradering av `yaml`/`ini`: ny eksakt versjon og `dist.integrity` (`npm view <pakke>@<versjon> dist.integrity`) i den innebygde lockfilen, kjør selvtesten.

**Utrulling:** konsumentene peker på `sikkerhet.yml` med en SHA, så sjekken kommer ikke av seg selv. Den påkrevde
`krav-sikkerhet` (org-ruleset) er pinnet i `Framtidmedia-no/ci-krav` (`.github/workflows/krav-sikkerhet.yml`). Bump SHA-en der
i en PR, og synk deretter kopiene i de andre orgene med `node scripts/sync-ci-krav.mjs --skriv` i `framtid-security`. Da gjelder
sjekken alle repoer. Repoer som i tillegg kaller `sikkerhet.yml` direkte (Norbruk, sbom, Elavit per 05.12.2026) får den når
deres egen SHA bumpes.

## csp-sjekk.yml — statisk CSP-sjekk (FRA-2030, fase 1)

Bare `::warning::`, aldri rødt (også når skriptet selv feiler). Leser CSP-en fra `next.config.*`, `vercel.json`, `index.html`,
`proxy.ts`/`middleware.ts` (rot og `src/`) og filer under `src/`, `lib/`, `app/` med `csp`/`sikkerhetsheader`/`security-headers`
i navnet, og varsler om:

- manglende CSP, manglende `report-uri`
- `'unsafe-eval'` uten dev-vakt på samme linje (`isDev`, `erDev`, `NODE_ENV`, `development`)
- wildcard-vert, skjema (`https:`, `data:` …) eller delt vert (`*.vercel.app`, `vercel.com`, `*.supabase.co`, `unpkg.com`,
  `cdn.jsdelivr.net` …) i `script-src`
- `*.supabase.co`/`*.vercel.app`/`unpkg.com` i `connect-src`
- `vercel.live` uten preview-vakt (`VERCEL_ENV`/`'preview'` i fila; statisk header i `vercel.json` gjelder alle miljøer)

Det er tekstanalyse, ikke kjøring: konstanter i samme fil slås opp (`const X = …`), verdier fra miljøvariabler kan ikke ses.
Standarden den måler mot er `src/csp.ts` i [framtid-security](https://github.com/Framtidmedia-no/framtid-security)
(`docs/csp.md`). Logikken ligger i `scripts/csp-sjekk.mjs`, selvtest i `tests/csp-sjekk.test.mjs`.

```yaml
name: CSP-sjekk
on:
  pull_request:
jobs:
  csp-sjekk:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/csp-sjekk.yml@<sha>
    with:
      ci-ref: <samme sha>   # valgfritt (standard main): versjonen av skriptet
      # path: apps/web      # valgfritt: mappe som sjekkes
    permissions:
      contents: read
```

Lokalt: `node scripts/csp-sjekk.mjs ../<repo>` (eller `--json`). Ikke rullet ut i konsumentrepoene ennå.

## supabase-test.yml — pgTAP og skjema-lint (FRA-1754)

Kundedata-nivået i sikkerhetsstandarden, som påkrevd PR-sjekk i repoer med Supabase og brukerdata. To jobber:

1. **drift:** de synkede universelle testene (`supabase/tests/database/0N-*.test.sql`) er like kanonisk kilde
   ([framtid-security](https://github.com/Framtidmedia-no/framtid-security), `sql/tests`) via `sql-guard.json`
   (sha256 per test, bumpes sammen med testene). Feiler hvis en test mangler, er håndredigert eller utdatert.
2. **pgtap:** `supabase start`, `supabase db lint --local --fail-on error` og `supabase test db`. Migrasjonene kjøres fra
   scratch, så jobben fanger også migrasjoner som ikke lar seg kjøre. **Portsikker (FRA-2339):** unikt prosjekt-id per kjøring
   (`<repo>-<run_id>-<attempt>-<pid>-<tilfeldig>`), tilfeldige ledige porter (20000-31999) skrevet inn i `supabase/config.toml`
   i jobbens arbeidskopi, tre forsøk med nye porter ved kollisjon, og opprydding i `if: always()` av egne containere, nettverk og
   volumer (etter label `com.supabase.cli.project=<id>`, aldri `docker prune`). Derfor kan jobben kjøre på de delte egne runnerne.
   `auth`, `storage`, `realtime`, `postgrest` og `kong` kjører fortsatt, fordi migrasjoner kan referere til `auth.users`,
   `storage.objects` og realtime-publikasjonen; resten (`studio`, `imgproxy`, `vector`, `edge-runtime`, `logflare`, `supavisor`,
   `mailpit`, `postgres-meta`) startes ikke. Jobben krever `supabase/config.toml` (ikke `config.jsonc`).
   Start og opprydding er flyttet ut i actionene `supabase-start-portsikker` og `supabase-stopp-portsikker` (egen seksjon under),
   (skriptene start.sh/stopp.sh kjøres via `$GITHUB_ACTION_PATH`, så de er låst til samme SHA som actionen). `supabase-test.yml` har samme logikk innlinet, så kallerens SHA-pin av workflowen dekker koden; testen sjekker at innlinet og action er identiske. Bruk alltid 40-tegns SHA, aldri `@main`.
   **Runner:** `runs-on`-inputen er tom som standard og betyr kallerens `vars.CI_RUNS_ON` (egne runnere), ellers `ubuntu-latest`,
   bak hele FRA-2060-vakten (samme uttrykk som `velg-runner.yml`: fork og ukjent hendelse går til GitHub, utenfor
   Framtidmedia-no også sentry/*, bot og avhengighetsbranch; push og workflow_dispatch av mennesker går til egne runnere også på ubeskyttede refs, FRA-2460). Send `runs-on: '"ubuntu-latest"'` for å tvinge GitHub-runner.
   De to jobbene er bevisst ikke slått sammen: begge sjekknavnene er påkrevd i Norbruk, publify og Elavit.

Security Advisor er bevisst ikke en PR-gate (den krever prosjektet i skyen); den kjøres ved utrulling og ukentlig.

```yaml
name: Supabase-test
on:
  pull_request:
jobs:
  supabase-test:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-test.yml@<sha>
    permissions:
      contents: read
```

Valgfrie inputs: `working-directory` (monorepo), `runs-on` (JSON), `supabase-version` (standard 2.115.0), `guard-ref`.
`sql-guard.json` har to nøkler: `tester` (påkrevd, eldre drift-sjekker leser bare den) og `valgfrie` (f.eks.
`06-ingen-user-metadata-i-autorisasjon`): sjekkes bare der fila finnes i konsumenten, mangel er ikke en feil.
Når testene i framtid-security endres: `node scripts/sync-sql.mjs --manifest > sql-guard.json` her (PR mot dette repoet), ellers
feiler framtid-security sin CI. Selvtest: `bash tests/supabase-drift.test.sh`, `bash tests/supabase-porter.test.sh` og en egen workflow som kjører hele jobben mot en grønn fixture.

## supabase-start-portsikker / supabase-stopp-portsikker — `supabase start` på delte runnere (FRA-2339)

**Image-register:** start-actionen henter Supabase-images fra `ghcr.io` (anonyme kall mot `public.ecr.aws` avvises med «Data limit
exceeded») og skriver `SUPABASE_INTERNAL_IMAGE_REGISTRY` til `GITHUB_ENV`, så `supabase test db` og `db lint` senere i jobben bruker det
samme. En verdi jobben alt har satt, beholdes. Actionen kan ikke lese `vars`, så for å kunne bytte register uten ny SHA-pin sender
kalleren `image-registry: ${{ vars.SUPABASE_IMAGE_REGISTRY }}`.

To composite actions for repoenes egne Supabase-jobber (database-/integrasjonstester, E2E) på runnere der flere jobber
kan dele Docker-daemon (egne runnere i Framtidmedia-no er nå én VM per jobb). Standard `supabase start` binder faste porter (54321/54322 ...) og navngir containere,
nettverk og volumer etter `project_id`, så to samtidige jobber kolliderer. Actionene er samme logikk som `supabase-test.yml` bruker
(den kaller dem selv), så det finnes bare én kopi: unikt `project_id` (`<repo>-<run_id>-<attempt>-<pid>-<tilfeldig>`), tilfeldige
ledige porter (20000-31999) for alle tjenester skrevet inn i jobbens kopi av `supabase/config.toml`, nye porter og nytt forsøk
(standard 3) ved portkollisjon, og en egen stopp-action som bare fjerner denne kjøringens ressurser (label
`com.supabase.cli.project=<id>`, aldri `docker prune`) og gjenoppretter `config.toml`.

Krav i jobben: `actions/checkout` og `supabase/setup-cli` først, og `supabase/config.toml` (ikke `config.jsonc`). Composite actions har
ikke post-steg, så stopp-actionen legges til av kalleren i `if: ${{ always() }}` (også når start eller testene feiler).
Én stack per jobb. Miljøvariabler satt på start-steget (f.eks. `TURNSTILE_SECRET_KEY` som `config.toml` leser med `env()`) arves av `supabase start`.

**Inputs (start):** `working-directory` (standard `.`), `ekskluder` (kommaseparert liste til `supabase start -x`; standard
`studio,imgproxy,vector,edge-runtime,logflare,supavisor,mailpit,postgres-meta`, tom streng starter alt) og `forsok` (standard `3`).

**Outputs** (`steps.<id>.outputs.<navn>`) og **miljøvariabler** (satt for resten av jobben):

| Output | Miljøvariabel | Innhold |
|---|---|---|
| `api-url` | `SUPABASE_URL` | `http://127.0.0.1:<api-port>` |
| `anon-key` | `SUPABASE_ANON_KEY` | lokal anon-/publishable-nøkkel fra `supabase status` |
| `service-role-key` | `SUPABASE_SERVICE_ROLE_KEY` | lokal service_role-/secret-nøkkel (maskert i loggen) |
| `db-url` | `SUPABASE_DB_URL` | Postgres-URL mot `<db-port>` |
| `api-port` | `SUPABASE_API_PORT` | porten til API-et (kong) |
| `db-port` | `SUPABASE_DB_PORT` | porten til Postgres |
| `studio-port`, `studio-url` | `SUPABASE_STUDIO_PORT`, `SUPABASE_STUDIO_URL` | Studio (kjører bare når `studio` ikke er ekskludert) |
| `inbucket-port`, `inbucket-url` | `SUPABASE_INBUCKET_PORT`, `SUPABASE_INBUCKET_URL` | e-postinnboksen (Mailpit; kjører bare når `mailpit` ikke er ekskludert) |
| `shadow-port`, `pooler-port` | | shadow-databasen og connection pooler |
| `project-id` | `SB_PROJECT_ID` | unikt prosjekt-id på formatet `<repo>-<run_id>-<attempt>-<8 hex>`, høyst 40 tegn (repo-delen kuttes og normaliseres til `[a-zA-Z0-9_.-]`, starter med bokstav). Supabase CLI kutter project_id til 40 tegn i docker-label og navn, så en lengre id gir stacker som stopp ikke finner (FRA-2463). Stopp-actionen rydder også alle andre stacker med prefikset i `SB_PROJECT_PREFIKS` (`<repo>-<run_id>-<attempt>-`) og label kuttet til 40 tegn |
| `original-project-id` | `SUPABASE_ORIGINAL_PROJECT_ID` | `project_id` slik det sto i `config.toml` (f.eks. for seed-skript som vil ha stack-navnet) |

Apper som antar faste porter (`http://127.0.0.1:54321`, `...:54322`) må i stedet lese portene fra disse variablene. Verktøy som leser
`supabase status` (f.eks. `pnpm env:local` i Norbruk, `supabase test db`) fungerer uendret, fordi `config.toml` i arbeidskopien er skrevet om.

**Bruk i en database-/integrasjonsjobb** (Norbruk `database`, Mobile-Drift `quality-gate`, Elavit):

```yaml
  runner:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/velg-runner.yml@<sha>
    permissions: { actions: read, contents: read }
  database:
    needs: runner
    if: ${{ !cancelled() }}
    # Egne runnere først, GitHub-runner som fallback og ved fork (se «Egne jobber som bruker velg-runner direkte» under).
    runs-on: ${{ (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || fromJSON(needs.runner.outputs.etiketter || '"ubuntu-latest"') }}
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@<sha>
      - uses: supabase/setup-cli@<sha>
        with: { version: <samme som lokalt> }
      - id: supabase
        uses: Framtidmedia-no/ci-workflows/.github/actions/supabase-start-portsikker@<sha>
        env:
          TURNSTILE_SECRET_KEY: <hvis config.toml leser den>
        with:
          ekskluder: studio,imgproxy,vector,logflare,edge-runtime   # behold mailpit hvis e-post testes
      - run: pnpm env:local            # eller bruk SUPABASE_URL/SUPABASE_ANON_KEY direkte
      - run: pnpm test:coverage
      - if: ${{ always() }}
        uses: Framtidmedia-no/ci-workflows/.github/actions/supabase-stopp-portsikker@<sha>
```

**E2E-jobb:** samme oppskrift, men appen og Playwright må peke på de dynamiske portene. Start appen etter at stacken er oppe, send
`SUPABASE_URL`/nøklene (allerede i miljøet) videre til appen (`NEXT_PUBLIC_SUPABASE_URL: ${{ steps.supabase.outputs.api-url }}`),
og bytt faste `127.0.0.1:54321`/`:54324` i `playwright.config`, workflowen og testene med `SUPABASE_URL` og `SUPABASE_INBUCKET_URL`
(husk å ikke ekskludere `mailpit` når testene leser e-post). Seed-skript som slår opp stacken på `project_id` bruker
`SUPABASE_ORIGINAL_PROJECT_ID` (eller `steps.<id>.outputs.original-project-id`). Bygg-steg som bakes inn med
`NEXT_PUBLIC_SUPABASE_URL` må kjøre etter start-steget.

Selvtest: `bash tests/supabase-porter.test.sh` (falske `supabase`/`docker`, ingen Docker trengs) og jobben `action-fixture` i
`selvtest-supabase.yml` (ekte stack, sjekker outputs, miljøvariabler og at opprydding ikke etterlater containere).

## supabase-live-drift.yml — drift-sjekk mot live stg/prd (FRA-1765)

pgTAP tester skjemaet bygget fra migrasjonene. Denne kjører de universelle kartleggingsspørringene mot den **ekte**
databasen via Supabase Management API (kun lesing av kataloger, ingen DB-passord, ingen radinnhold i utskriften), så en ACL
som er endret manuelt i stg/prd blir fanget. Sjekker: anon default-ACL, anon-kjørbare funksjoner, tabeller uten RLS,
anon-skriv, `using (true)` og `user_metadata` i autorisasjon.
Skjemaer (FRA-2454): alltid `public`, pluss `tests_skjemaer` og `tests_private_skjemaer` i `_config.sqlinc`; partisjoner
følger forelderkjeden. Unntak matcher på (skjema, navn), så `('kategori')` fritar bare `public.kategori` og
`('kategori', 'crm')` bare `crm.kategori`. Et oppgitt skjema som mangler i databasen gir rødt (`skjema_mangler`). Skjemalistene leses strengt: bare
`insert into tests_skjemaer values ('navn') [on conflict do nothing]` (og `create temp table`). Alt annet som nevner dem gir rødt. Det samme gjør en psql-kommando eller backslash i konfigen (`\ir`), siden live-sjekken ikke følger den.
Den leser også auth-konfigen og er rød hvis telefon- eller WebAuthn-MFA er slått på, eller feltet mangler (FRA-2892). Et repo
som har bygget støtte unntar typen med `tillatte-mfa-faktorer: phone` eller `web_authn`. Selvtest uten Docker:
`node --test tests/live-drift-faktorer.test.mjs tests/live-drift-konfig.test.mjs`. Unntakene gjenbrukes fra prosjektets pgTAP-konfig
(`supabase/tests/database/_config.sqlinc`) og fra registeret `public.offentlige_tabeller` hvis det finnes.

```yaml
name: Supabase live-drift
on:
  workflow_dispatch:
  # schedule: [{ cron: '30 3 * * *' }]   # først når kjøringen er grønn og støyfri
jobs:
  prd:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-live-drift.yml@<sha>
    with: { miljo: prd, project-ref: <ref> }   # eller secret SUPABASE_PROJECT_REF
    secrets:
      SUPABASE_ACCESS_TOKEN: ${{ secrets.SUPABASE_ACCESS_TOKEN }}   # Doppler ci, synket til GitHub
    permissions: { contents: read }
```

Én jobb per miljø (stg/prd). Valgfrie inputs: `config-file`, `working-directory`, `hopp-over` (kommaseparerte kind), `tillatte-mfa-faktorer`, `runs-on`, `environment`.
Tokenet kan ligge som environment-secret: sett `environment: prd` og send `SUPABASE_LIVE_DRIFT_TOKEN: ${{ secrets.SUPABASE_LIVE_DRIFT_TOKEN }}` med navn
(miljø-secrets når jobben bare hvis kalleren sender dem med navn). Tom `environment` (standard) betyr ingen environment, så eksisterende kallere er uendret.
Rødt betyr nye funn: rett opp med en migrasjon, ikke ved å utvide unntakene. Selvtest: `bash tests/live-drift.test.sh`
(engangs-Postgres bak en falsk Management API) og `selvtest-live-drift.yml`. Aldri kjør selvtesten mot en ekte database.

## ssrf-drift.yml — SSRF-guard er lik kanonisk (FRA-976)

Feiler hvis den genererte `src/lib/net/ssrf.ts` mangler, er redigert for hånd eller er utdatert mot
`security-guard.json` (sha256 per variant, bumpes sammen med `src/ssrf.ts` i
[framtid-security](https://github.com/Framtidmedia-no/framtid-security)). Kilden synkes inn med
`node scripts/sync.mjs <repo> [--server-only]` der.

```yaml
name: SSRF-drift
on:
  pull_request:
jobs:
  ssrf-drift:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/ssrf-drift.yml@main
```

Valgfri input: `path` (default `src/lib/net/ssrf.ts`).

## branch-sweep.yml — Ukentlig branch-sveip

Kjører mandager og sletter brancher i alle repoer hos Framtidmedia-no, Gange-Rolv-AS og frlund3
som er **merget og eldre enn 7 dager**. Behold-lista er eksakt: `main`, `Main`, `dev`, `Dev`, `DEV`,
`beta`, `Beta`, pluss beskyttede brancher og brancher med åpen PR.

«Merget» betyr null commits foran default-branchen, *eller* en merget PR fra branchen der PR-ens
head-SHA er identisk med branchens nåværende SHA (squash-merge gjør at commit-telling lyver).
Alt annet beholdes og listes som «uavklart» i run-summary. Slettede brancher logges med SHA og kan
gjenopprettes:

```bash
gh api -X POST repos/<eier>/<repo>/git/refs -f ref=refs/heads/<navn> -f sha=<sha>
```

Kjør manuelt fra Actions-fanen. `dry-run` er på som default ved manuell kjøring.

Trenger secret `BRANCH_SWEEP_TOKEN` (PAT med repo-tilgang i alle tre eierne; kilden er Doppler
`felles/prd` → `GITHUB_BRANCH_SWEEP_TOKEN`). Dette er ikke en reusable workflow — den kjører bare her.

## tree-gronn.yml — gjenbruk av grønt resultat (FRA-863, FRA-2060)

Uten inputs: svarer `skip=true` på push når samme tree var grønt på en `pull_request`-kjøring av samme workflow, mot samme
branch og med basen som forfar til PR-headen. Med `sparing: true` gjelder den også PR, og svarer `hopp-tung` og `hopp-supabase`.

Rekkefølge med `sparing: true`, og ved all tvil kjøres alt:

1. Endringen rører `.github/`, lockfiler, `package.json`, migrasjoner, Supabase-konfig eller sikkerhetsrelevant konfig: **full CI**.
2. Bare dokumentasjon (`docs/**/*.md|txt` og `*.md` på rot, ikke `CLAUDE.md`/`AGENTS.md`/`.mdx`): hopp over tunge jobber.
3. Samme tree-SHA har en fullført **push**-kjøring av samme workflow på en beskyttet branch, der hver jobb i `bevis-jobber`
   har `success`, og alle vellykkede jobber kjørte på **GitHub sine runnere**: hopp over tunge jobber. PR-kjøringer, hoppede jobber
   og kjøringer på egne runnere er aldri bevis. Egne runnere godtas ikke som bevis, så et repo som kjører på dem får docs- og
   Supabase-hopp, men ikke gjenbruk av tree.
4. Ellers kjører tunge jobber. Supabase hoppes over bare når ingen filer under `supabase/` er endret.

### Ta det i bruk i et konsumentrepo

Forutsetning: `main` og `dev` er beskyttet, og workflowen kjører på `push` til dem (det er push-kjøringen som blir beviset).
Bruk `<sha>` fra siste commit på `main` her. `bevis-jobber` er de **eksakte** sjekknavnene, slik de står i Checks.

```diff
 name: CI
 on:
   pull_request:
+    types: [opened, synchronize, reopened, edited]
+  push:
+    branches: [main, dev]
+concurrency:
+  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}
+  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
 jobs:
+  tre:
+    uses: Framtidmedia-no/ci-workflows/.github/workflows/tree-gronn.yml@<sha>
+    permissions: { contents: read, actions: read }
+    with:
+      sparing: true
+      bevis-jobber: |
+        lint-port / Lint-port (endrede filer + terskel mot base)
+        test
   lint-port:
+    needs: tre
+    if: ${{ !cancelled() }}
     uses: Framtidmedia-no/ci-workflows/.github/workflows/lint-gate.yml@<sha>
+    with:
+      hopp-over: ${{ needs.tre.outputs.hopp-tung == 'true' }}
   supabase-test:
+    needs: tre
+    if: ${{ !cancelled() }}
     uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-test.yml@<sha>
+    with:
+      hopp-over: ${{ needs.tre.outputs.hopp-supabase == 'true' }}
   test:
+    needs: tre
+    if: ${{ !cancelled() && needs.tre.outputs.hopp-tung != 'true' }}
     runs-on: ubuntu-latest
```

Regler som må følges:

- **Ikke før opp Supabase-jobben i `bevis-jobber`.** Den er `skipped` på vanlige kodeendringer, og da ville kjøringen aldri blitt
  bevis. Beviset krever uansett at hele kjøringen er `success`, så en rød pgTAP stopper gjenbruk når den har kjørt.
- **`if: !cancelled()` er påkrevd.** Uten den blir jobben hoppet over hvis `tre` feiler, og en hoppet jobb ser grønn ut.
- **Aldri `if:` på selve skip-verdien for en `uses:`-jobb.** Da forsvinner sjekknavnene inni den, og påkrevde sjekker blir stående
  og vente. Send `hopp-over` inn.
- **Beholder navnet:** `Lint-port (…)` og `Supabase pgTAP og lint` blir `skipped`, som teller som bestått. Den nøstede `Velg runner`
  blir også `skipped`, så den skal ikke være en påkrevd sjekk.
- **`edited` er påkrevd.** Sjekkene følger head-SHA-en, så uten den kan en PR flyttes fra `dev` til `main` og beholde en hoppet
  sjekk. Ved endret base vurderes alt på nytt. Ved endret tittel eller tekst gjentas ikke tung CI hvis siste kjøring på samme
  head og base er grønn. Bruk ikke et eget `if` på `edited`: en hoppet kjøring ville erstattet en rød sjekk med `skipped`.
- **Secret-skanning og sikkerhet kobles aldri til sparingen.** `sikkerhet.yml`, `krav-sikkerhet` og CodeQL har ingen hopp-input,
  ligger i egen workflow og kjører på hver PR og **alltid på push til `dev` og `main`**.
- Ikke sett `concurrency` med avbrudd på workflows som deployer eller migrerer.
- **Sentral concurrency (FRA-947).** De gjenbrukbare PR-workflowene (`lint-gate`, `ssrf-drift`, `supabase-test`, `csp-sjekk`,
  `sikkerhet`, `tree-gronn`, `claude-review`, `codex-review`) har selv `concurrency` på toppnivå, så en ny push på samme PR
  avbryter forrige kjøring uten at kallerne må gjøre noe. Gruppen er
  `cw-<fil>-${{ github.repository }}-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}` med
  `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`. Prefikset `cw-<fil>-` må være unikt, siden `github.workflow`
  i en kalt workflow er kallerens navn: lik gruppe i kaller og kalt gir selv-kansellering. Push til `dev`/`main` avbrytes aldri.
  Kallere trenger ikke egen `concurrency` for disse, men den skader ikke (annen gruppe). `supabase-test` har i tillegg `working-directory` og input `concurrency-suffiks` i gruppen (monorepo: flere apper
  går parallelt). Kaller du ellers samme workflow to ganger fra én kallerfil, deler de gruppe og den ene avbrytes. `velg-runner`, deploy-, migrerings-, tidsstyrte og sentry-workflows
  har bevisst ingen. Selvtest: `bash tests/concurrency.test.sh`.
- **Egne jobber som bruker `velg-runner` direkte** skal ha fork-vakt og fallback, ellers blir et feilet valg en hoppet sjekk:

```yaml
  bygg:
    needs: runner
    if: ${{ !cancelled() }}
    runs-on: ${{ (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || fromJSON(needs.runner.outputs.etiketter || '"ubuntu-latest"') }}
```

- **Ett runner-valg per kjøring.** `velg-runner` går på en hostet runner (den er fallbacken når egne runnere er fulle eller nede),
  og GitHub fakturerer minst ett minutt per jobb selv om den varer i sekunder. Har kjøringen alt en `runner`-jobb, send valget
  videre i stedet for å la hver gjenbrukbar workflow velge på nytt: `lint-gate.yml` og `sikkerhet.yml` tar input `runs-on`.
  I `lint-gate.yml` hoppes den interne `runner`-jobben over når inputen er satt; er den tom (f.eks. fordi kallerens valg feilet),
  velger porten selv som før. FRA-2060-vakten står i hver `runs-on` uansett, så bot-, fork- og sentry-kjøringer går til GitHub
  også om kalleren sender egne etiketter.

```yaml
  runner:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/velg-runner.yml@<sha>
    permissions: { actions: read, contents: read }
  lint-port:
    needs: runner
    if: ${{ !cancelled() }}
    uses: Framtidmedia-no/ci-workflows/.github/workflows/lint-gate.yml@<sha>
    with:
      runs-on: ${{ needs.runner.outputs.etiketter }}
    permissions: { actions: read, contents: read }
```

  Uten `runner`-jobb kan en jobb bruke `fromJSON(inputs.runs-on || vars.CI_RUNS_ON || '"ubuntu-latest"')` bak vakten, slik
  `supabase-test.yml` gjør for både `pgtap` og `drift`. Det koster ingen hostet jobb, men gir heller ikke overløp til GitHub når
  egne runnere er fulle eller nede (jobben venter i kø).

`hopp-over` er en vanlig input. En PR som endrer repoets egen workflow-fil kan derfor sette den, på samme måte som den kan fjerne
en jobb. Sparingen gjør ikke dette verre, men beskytter heller ikke mot det: vernet er review av `.github/` og `krav-sikkerhet`.

Verifiser sparingen: `gh run view <id> --json jobs --jq '.jobs[] | [.name,.conclusion] | @tsv'` på en synk-PR skal vise `skipped` på de
tunge jobbene, og Summary skal vise grunnen fra `tree-gronn`. En PR med endret kode skal vise `success`.

`velg-runner.yml` (FRA-2460: alt på egne runnere, kø i stedet for overløp) sender fork og ukjente hendelser til GitHub sine runnere. Utenfor Framtidmedia-no, Framtid-Tech-Helge, Framtid-Tech-Frank og Gange-Rolv-AS går også
bot-kontoer (Renovate, Dependabot) og `renovate/`-, `dependabot/`- og `sentry/`-brancher dit, fordi runnerne der kan være persistente. I de fire organisasjonene er hver egen runner en
engangs-VM (FRA-2464, FRA-3355), så de går til egne runnere (FRA-3259). I Framtidmedia-no, Framtid-Tech-Helge og Framtid-Tech-Frank gjelder det også hemmelighetsjobbene i `sentry-agent.yml`, `sentry-lukk.yml`, `claude-review.yml` og `dependency-sak.yml`.
Unntaket er `triage` og `fiks` i `sentry-agent.yml`: de bruker `harden-runner`, som ikke gjør noe på egne runnere i gratisversjonen, så de er hostet. Push og `workflow_dispatch` av mennesker går til egne runnere, også på ubeskyttede refs. Overløp til GitHub er opt-in med repo-variabelen
`CI_TILLAT_OVERLOP=true` (`CI_ALDRI_OVERLOP=true` overstyrer den). Uten opt-in kjører selve valget på egne runnere og koster ingen hostet minuttjobb, og et oppslag som feiler gir egne runnere.
Repoer med opt-in beholder én hostet valg-jobb, ellers ville valget stått i den samme køen. Når `hopp-over` er på, startes den ikke i det hele tatt.

Selvtest: `bash tests/tree-gronn.test.sh` (falsk `gh`, ingen nettverk) og `selvtest-ci-sparing.yml` (ekte hendelser).

## runner-vakt.yml — ingen bar hostet `runs-on` i endrede workflow-filer (FRA-2580)

Hostede GitHub-minutter er det som koster penger. Org-variabelen `CI_RUNS_ON` (`["self-hosted","framtid-ci"]`, bare private repoer)
gir egne runnere, men en jobb med `runs-on: ubuntu-latest` ignorerer den og lekker minutter. `runner-vakt.yml` kjører på `pull_request`
og leser **bare workflow-filer (`.github/workflows/` og `.github/paakrevd/`, `*.yml|yaml`) som PR-en legger til eller endrer** (diff mot base fra PR-API-et).
Eksisterende filer PR-en ikke rører blokkerer aldri, så vi rydder gradvis. I en endret fil teller bare `runs-on`-linjer (i blokkform: listelinjer) som PR-en har lagt til eller endret, funnet fra `patch` i `pulls/<n>/files`. En Renovate-pinn som bare endrer en `uses:`-linje blir dermed aldri rød av en eldre bar `runs-on` i samme fil. Nye filer sjekkes helt, og mangler API-et `patch` (stor diff), sjekkes hele fila. Jobben henter aldri PR-kode: filene hentes som tekst via
API-et (fra head-repoet, også for fork) og leses av `scripts/runner-vakt/hostet.mjs`.

For hver jobb med `runs-on` gir vakten `::error file=…,line=…` når verdien er en ren hostet etikett (`ubuntu-*`, `windows-*`, `macos-*`,
også i liste- og blokkform) eller et uttrykk med en slik etikett, og den ikke
- bruker `needs.<jobb>.outputs.etiketter` (velg-runner), `vars.CI_RUNS_ON` eller `inputs.runs-on`, eller
- har `# hostet: <grunn>` på samme linje eller linja rett over (grunn er påkrevd).

Samme feil gis for hostet runner som kommer inn bakveien (FRA-3259): `with: runs-on:` med bar etikett på en `uses:`-jobb,
`default:` med bar etikett på workflow_call-inputen `runs-on`, og kall av `sikkerhet.yml` eller `supabase-live-drift.yml` uten
`with: runs-on` (eldre pinner har `ubuntu-latest` som standardverdi). Vakten ser bare filer i repoet PR-en gjelder: en påkrevd
arbeidsflyt fra organisasjonens regelsett sjekkes der kilden redigeres (`.github/paakrevd/`), og CodeQL standardoppsett er en
repoinnstilling (`runner_type: labeled`, `runner_label: framtid-ci`), ikke en fil.

`'ubuntu-latest'` som fallback inni FRA-2060-vakt-uttrykket er lov, siden uttrykket bruker etikettene. `uses:`-jobber har ingen `runs-on` og
hoppes over. Selve vakten kjører på egne runnere via velg-runner-mønsteret (se «Egne jobber som bruker `velg-runner` direkte» under
tree-gronn), med fork-vakt og fallback. Input `runs-on` sender kallerens eget valg videre og hopper over den interne `runner`-jobben.

Riktig måte å skrive en jobb på (lim inn, bytt `<sha>` med en SHA fra ci-workflows):

```yaml
  runner:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/velg-runner.yml@<sha>
    permissions: { actions: read, contents: read }
  bygg:
    needs: runner
    if: ${{ !cancelled() }}
    runs-on: ${{ (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || fromJSON(needs.runner.outputs.etiketter || '"ubuntu-latest"') }}
```

Skal jobben med vilje være hostet (den overvåker runnerne selv, eller er macOS), skriv grunnen:

```yaml
    # hostet: overvåker de egne runnerne og må kjøre utenfor dem
    runs-on: ubuntu-latest
```

Kall (kreves for alle Framtid-repoer via `krav-sikkerhet` i `ci-krav`):

```yaml
  runner-vakt:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/runner-vakt.yml@<sha>
    with:
      ci-ref: <samme sha>
    permissions: { actions: read, contents: read, pull-requests: read }
```

Jobbene i dette repoet som er hostet med vilje har `# hostet:`-grunn. `ci-workflows` er offentlig: der er hostede minutter gratis, og egne
runnere er stengt for offentlige repoer. De gjenbrukbare workflowene `claude-review`, `codex-review` og `doppler-synk` er hostet med vilje
fordi de bruker hemmeligheter og/eller ubetrodd PR-innhold. Selvtest: `bash tests/runner-vakt-hostet.test.sh` (falsk `gh`, ingen nettverk).

## codex-review.yml — rådgivende AI-review (Gange-Rolv, GR-1733)

Rådgivende review av hver pull request med OpenAI (`openai/codex-action`, SHA-pinnet). Den blokkerer aldri merge og skal ikke
være en required check. Fork-PR-er, utkast, Renovate og Dependabot hoppes over, og uten nøkkel hopper den over seg selv.
Dette er Gange-Rolv sin variant. Framtid Tech bruker `claude-review.yml` med en egen nøkkel, og de to deler aldri nøkkel.

Kall fra et privat repo (`.github/workflows/codex-review.yml`), pinnet til SHA:

```yaml
name: Codex-review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: codex-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  codex-review:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/codex-review.yml@<SHA> # main
    secrets:
      OPENAI_REVIEW_API_KEY: ${{ secrets.OPENAI_REVIEW_API_KEY }}
```

Nøkkelen `OPENAI_REVIEW_API_KEY` er en org-secret i `Gange-Rolv-AS` (Doppler `gange-rolv-review/prd`, org-sync til private repoer).
Send den eksplisitt, aldri `secrets: inherit`. Valgfrie `with:`-inputs: `model` (default `gpt-5.5`), `effort` (default `medium`),
`max-findings` (default `15`).

Hvordan den er bygget: et steg henter diffen (`gh pr diff`) til en fil, Codex leser den i read-only-profil uten GitHub-token og
svarer med JSON etter et fast skjema, og et siste steg validerer svaret og legger inn én review (filer må finnes i diffen, tak på
antall og lengde, hemmeligheter fjernet). Modellen velger aldri kommando mot GitHub. Postelogikken testes i
`tests/codex-review.test.py`, som kjøres av `selvtest.yml`.

## doppler-synk.yml — Doppler-webhook som starter synken (FRA-2250)

En endring i et registrert Doppler-prosjekt starter instansens synk-workflow (`doppler-synk-framtid.yml` her,
`doppler-synk-gr.yml` i `Gange-Rolv-AS/gr-doppler-synk`) via `workflow_dispatch` med `utlost_av_endring=true`.
Framtid og Gange-Rolv har hvert sitt token og deler aldri webhook eller token.

**Token:** finkornet PAT med bare **Actions: Read and write** (pluss Metadata R) på akkurat instans-repoet, maks 366 dagers utløp.
Ikke Contents-skrivetilgang (`repository_dispatch` krever det, og på `ci-workflows` betyr det rett til å pushe brancher og tags).
Tokenet ligger i Doppler `felles/prd` (Framtid) eller `gange-rolv-felles/prd` (GR) som `GITHUB_DISPATCH_TOKEN_DOPPLER_SYNK`,
aldri i `doppler-synk`-prosjektet som synker til workflowens eget miljø.

**Nytt prosjekt i registeret:** lag én webhook i prosjektet med `POST https://api.doppler.com/v3/webhooks?project=<prosjekt>`:

- `url`: `https://api.github.com/repos/<eier>/<repo>/actions/workflows/<workflow-fil>/dispatches`
- `authentication`: `{"type":"Bearer","token":"<verdien av GITHUB_DISPATCH_TOKEN_DOPPLER_SYNK>"}` (les verdien i et script, skriv den aldri ut)
- `payload`: `{"ref":"main","inputs":{"modus":"synk","utlost_av_endring":"true"}}`
- `enabledConfigs`: nøyaktig de configene registeret leser (`<prosjekt>/<config>/<NØKKEL>` i `doppler`-feltene)
- `name`: `doppler-synk-dispatch`

Doppler lagrer en kopi av tokenet i hver webhook. Ved rotering må alle webhooks oppdateres (`PATCH /v3/webhooks/webhook/<slug>`).
Merk at `utlost_av_endring=true` uten filter lar synken skrive alle Auth-mål som er påkoblet. Inputen er bare for webhooken.

Test: legg `dev` midlertidig inn i `enabledConfigs`, sett en ufarlig nøkkel i `dev`, se etter en ny `workflow_dispatch`-kjøring
(`gh run list --workflow <fil> --event workflow_dispatch`), slett nøkkelen og fjern `dev` fra `enabledConfigs` igjen.

## dependency-sak.yml — Linear-saker for Renovate-PR-er (FRA-2767)

Åpne major-oppdateringer samles per repo. Sikkerhetsfikser får egne saker i Triage. Logikken ligger i `scripts/dependency-sak/sak.mjs`
og testes i `tests/dependency-sak.test.mjs` (selvtest-jobben for sentry-agent-scriptene).

| PR fra Renovate | Når kommer saken | Når lukkes den |
|---|---|---|
| `major` uten `security` | Én samlesak per repo i Backlog. Åpne Renovate-PR-er oppdateres ved PR-hendelser og på den daglige kjøringen | Når listen er tom. Samme sak gjenåpnes ved neste major |
| `major` med `security` | Én sak per PR i Triage når PR-en åpnes eller får label | Når PR-en merges |
| `security` uten `major` | Daglig kjøring: PR-en er fortsatt åpen etter 48 timer, eller CI på PR-en er rød | Når alle PR-ene i saken er merget (minst én merget, resten merget eller lukket) |

- **Én sak per sårbarhet og Linear-team for patch og minor.** Nøkkelen er første GHSA i PR-teksten, ellers første CVE. Uten noen ID blir det én
  sak per PR. Tittel: `Sikkerhet: <pakke> <fra> → <til> (<GHSA>) i N repoer`, og hver PR ligger som vedlegg. Tittel og
  beskrivelse regnes ut fra vedleggene ved hver kjøring, så notater skrives som kommentarer.
- **Ingen doble saker på tvers av repoer.** GitHub-concurrency gjelder bare innen ett repo. Saken får derfor en
  deterministisk ID (UUID v4-format avledet av team og sårbarhet, sendt som `id` i `issueCreate`). Samme ID kan ikke bli
  to saker. Feiler opprettelsen, leser kjøringen saken med den ID-en og legger PR-en til som vedlegg. Det fungerer
  uansett hvilken feil Linear gir. `attachmentCreate` oppdaterer vedlegget hvis samme URL allerede ligger på saken
  (verifisert mot Linear-skjemaet 18.12.2026).
- **Lukket sak, ny PR:** en lukket sårbarhetssak åpnes igjen når en ny PR for samme sårbarhet legges til (ikke ved daglige
  oppdateringer av PR-er som allerede er vedlegg, så en sak du har avvist for hånd blir ikke gjenåpnet hver dag).
- **Rød CI** oppdages av den daglige kjøringen (check runs med `failure`/`timed_out`/`startup_failure` eller commit-status
  `failure`/`error`), altså innen et døgn.
- **Ubetrodd data** (PR-tittel og -tekst) leses av skriptet fra hendelsesfila og GitHub-API-et, aldri via `${{ }}` i `run:`.
  Skriptene hentes fra ci-workflows på `ci-ref` (i ci-workflows selv: `main`), aldri fra PR-en. Jobben står på hostet runner
  og har bare lese-rettigheter til GitHub (`contents`, `pull-requests`, `checks`, `statuses`).

Kalleren i hvert repo (erstatter den gamle kopien av hele workflowet):

```yaml
name: Dependency-sak i Linear
on:
  pull_request:
    types: [opened, reopened, labeled, closed]
  schedule:
    - cron: '23 5 * * *'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  dependency-sak:
    permissions: { contents: read, pull-requests: read, checks: read, statuses: read }
    uses: Framtidmedia-no/ci-workflows/.github/workflows/dependency-sak.yml@<SHA> # main
    with:
      ci-ref: <samme SHA>
      team-key: ${{ vars.LINEAR_TEAM_KEY }}
    secrets:
      LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}
```

Repoene som fortsatt har en kopi av det gamle workflowet (sak for hver sikkerhets-PR når den åpnes), får ikke den nye
oppførselen før kalleren over er rullet ut der.
