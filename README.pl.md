# agent-verify-runner

> **Tworząc Phanesa, nie robimy tylko rzeczy komercyjnych - dzielimy się też tym, co może przydać się innym.** Dziś publikujemy `agent-verify-runner`, bo wierzymy, że może pomóc każdemu, kto pozwala agentom AI pisać i weryfikować kod. Jak będziesz mieć chwilę, zajrzyj na [getphanes.com](https://getphanes.com). A jeśli to repo Ci się przyda, zostaw proszę gwiazdkę.

**Twój agent AI mówi "zrobione". To sprawia, że musi to udowodnić.**

`agent-verify` to mały runner dla agentów AI piszących kod (Claude Code, Cursor, Codex i inne). Agent uruchamia przez niego testy, lint i buildy
i zamiast tysięcy linii logów dostaje JEDEN krótki werdykt w JSON. Dla Claude Code jest też **bramka Stop**: agent nie może zakończyć tury,
dopóki kod, który zmienił, nie ma zaliczonej weryfikacji.

Polski | [English](README.md)

## Co z tego masz

| | |
|---|---|
| **Dowód zamiast obietnic** | Agent nie skończy zdaniem "wszystkie testy przechodzą", jeśli check naprawdę nie przeszedł dla dokładnie tego kodu na dysku (bramka Stop w Claude Code). |
| **Krótkie odpowiedzi** | Jedna linia JSON na przebieg. Każda porażka zachowuje komunikat i kontekst; pełny log zostaje na dysku. |
| **Bez zbędnych powtórek** | Ten sam kod, ten sam werdykt, od ręki. Każda edycja zmienia odcisk kodu i check biegnie od nowa. |
| **Bez fałszywych zaliczeń** | Crash, timeout albo brak linii podsumowania to porażka, nawet gdy kod wyjścia mówi 0. |

Działa z każdym językiem i każdym narzędziem do testów (potrzebuje tylko polecenia, które kończy się kodem wyjścia). Zero zależności, Node 18 lub nowszy.
W repo jest Agent Skill (`SKILL.md`), żeby Claude Code, Cursor, Codex i inne agenty używały go poprawnie.

## Po co

Agenci AI weryfikują własną pracę cały dzień. Cztery rzeczy psują się wciąż od nowa:

- **Logi zalewają kontekst.** Test drukuje tysiące linii, a agent trzyma je wszystkie w kontekście przez każdą następną turę.
- **Fałszywe zaliczenia.** Skrypt, który wyłożył się w połowie, przekroczył czas albo nie wydrukował podsumowania, w niektórych układach i tak kończy się kodem 0, a agent melduje "testy przechodzą".
- **Ten sam zestaw biegnie w kółko** na kodzie, który się nie zmienił, a agent nie odróżnia świeżego wyniku od starego.
- **"Zrobione" bez dowodu.** Agent edytuje kod i kończy turę zdaniem "wszystkie testy przechodzą", nie uruchomiwszy niczego.

`agent-verify` naprawia wszystkie cztery małą, nudną, deterministyczną nakładką i hookiem, który żąda dowodu zamiast ufać słowom.

## Co dostajesz

- **Jedna linia JSON na przebieg:** werdykt, powód, liczniki, każda nieudana linia z kontekstem, ścieżka pełnego logu.
- **Nigdy fałszywego zaliczenia.** Przebieg przechodzi tylko wtedy, gdy nic mu nie przeczy: brak przekroczenia czasu, brak sygnału zabicia, kod wyjścia 0, obecna wymagana linia podsumowania (gdy ją wymagasz) i zero nieudanych linii.
- **Cache wg dokładnego stanu drzewa.** Odcisk obejmuje HEAD, każdą zmianę (dodaną do indeksu i nie), pliki nieśledzone i pliki lock. Ten sam odcisk = ten sam kod = zapisany werdykt (`cached: true`). Każda edycja zmienia odcisk.
- **Bramka przed pushem i wydaniem:** `agent-verify --status <check>` kończy się kodem 0 tylko wtedy, gdy zapisane zaliczenie jest ważne dla bieżącego drzewa.
- **Dowody porażki nigdy nie są ucinane.** Każda nieudana linia niesie kolejne linie. Awaria bez nieudanych linii niesie linie błędów i ogon wyjścia.
- **Przekroczenie czasu zabija całe drzewo procesów**, więc zawieszony proces potomny nie utrzyma runnera w oczekiwaniu.
- **Działa też poza gitem** (wtedy liczy odcisk z drzewa plików).
- **Rozumie prawdziwe wyjście testów.** `node:test`, TAP i Python `unittest` są parsowane do dokładnych liczników i nieudanych testów z komunikatami. Każdy parser powstał na zebranym, prawdziwym wyjściu. Inne narzędzia działają przez kod wyjścia i wzorce linii.
- **Bramka Stop dla Claude Code:** agent nie może zakończyć tury, dopóki kod, który zmienił, nie ma ważnej weryfikacji. Dowodem jest werdykt runnera dla bieżącego drzewa, a nie zdanie z ostatniej wiadomości agenta.
- **`init` pisze konfigurację za Ciebie** na podstawie tego, co projekt sam deklaruje (skrypty package.json, pytest, Go, Cargo).

## Szybki start

```sh
git clone https://github.com/phanes-ads/agent-verify-runner.git
cd agent-verify-runner
npm link            # dodaje `agent-verify` do PATH (albo: node bin/agent-verify.mjs ...)
```

W swoim projekcie:

```sh
agent-verify init            # zapisuje agent-verify.config.json na podstawie tego, co deklaruje projekt
agent-verify unit            # nazwany check ...
agent-verify "npm test"      # ... albo dowolne polecenie
```

## Jak to wygląda

Prawdziwe wyjście z własnego zestawu tego repozytorium (`node --test`, 98 testów). Udany przebieg, jedna linia:

```json
{"command":"npm test","name":"npm_test","ok":true,"reason":null,"exitCode":0,"format":"node-test","counts":{"ok":98,"fail":0},"failures":[],"durationMs":24442,"logPath":".agent-logs/2026-12-22T20-31-01-280Z-npm_test.log","logBytes":7228,"completed":true,"cached":false,"reportBytes":402}
```

Uruchom ponownie bez dotykania kodu, a dostaniesz ten sam werdykt po pół sekundy, z `"cached":true`, zamiast po 24 sekundach.

Przy jednym nieudanym teście raport go nazywa, z komunikatem i miejscem (tu skrócony):

```json
{"ok":false,"reason":"exit code 1","exitCode":1,"format":"node-test","counts":{"ok":98,"fail":1},
 "failures":[{"line":"✖ injected failure (1.9145ms)","location":"test/zz-injected.test.mjs:2:1",
   "context":["  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:","  + actual - expected", "..."]}]}
```

A to usłyszy agent Claude Code, gdy próbuje skończyć bez dowodu (bramka Stop, z żywej sesji):

```json
{"decision":"block","reason":"agent-verify: the code changed in this session has no valid verification: unit (no cached result). Run: agent-verify unit. Do not stop until each of them returns \"ok\": true for the current tree."}
```

## Bramka Stop dla Claude Code: dowód, nie deklaracja

Częsta usterka: agent edytuje kod i kończy turę zdaniem "wszystkie testy przechodzą", nie uruchomiwszy niczego. Hooki, które czytają
wiadomość agenta albo log, można zadowolić słowami. Ta bramka nie da się oszukać: pyta runnera, czy istnieje zaliczenie **dla dokładnie tego drzewa na dysku**.

```sh
agent-verify hook install claude --check=unit,lint      # zapisuje hooki Stop i SessionStart do .claude/settings.json
agent-verify hook install claude --protect              # ... oraz reguły deny, by narzędzia edycji agenta nie przepisały plików bramki
agent-verify hook install claude --scope=local          # .claude/settings.local.json (bez commitowania)
agent-verify hook install claude --scope=user --dry-run # pokaż, co trafiłoby do ~/.claude/settings.json
agent-verify hook uninstall claude                      # usuwa tylko to, co dodał instalator
```

Instalator dodaje dwa hooki. **SessionStart** zapisuje *punkt odniesienia* na starcie sesji: odcisk drzewa, wymagane checki, ich definicje
i liczbę zaliczonych testów z ostatniego PASS. Nic nie drukuje, więc nic nie trafia do kontekstu modelu. `resume` i `compact` zachowują istniejący punkt odniesienia.
Punkt odniesienia leży **poza projektem** (w `~/.agent-verify/`, jeden plik na projekt i sesję), więc nie jest częścią drzewa, które edytuje agent.
**Stop** porównuje z nim bieżący stan, więc commit niczego nie ukrywa: "kod zmienił się w tej sesji" jest faktem, a nie zgadywaniem z `git status`.

### Co bramka łapie

| Agent robi to | Bramka |
|---|---|
| Kończy turę bez uruchomienia checków | blokuje i podaje dokładne polecenie |
| Edytuje po PASS albo ostatni przebieg padł | blokuje |
| Commituje niezweryfikowany kod (potem czyste drzewo) | blokuje: drzewo różni się od punktu odniesienia sesji |
| Przepisuje wymagany check (polecenie, `expectSummary`, wzorce, format), żeby zawsze przechodził | blokuje, nawet przy PASS |
| Usuwa check z konfiguracji albo opróżnia `stopGate.checks` | blokuje: lista wymaganych została zapisana na starcie |
| Usuwa lub pomija padające testy zamiast je naprawić | blokuje, gdy liczba zaliczonych testów spadła poniżej ostatniego PASS sprzed sesji |
| Wyłącza `strict` w konfiguracji w trakcie sesji | bez efektu: tryb strict jest zapamiętany ze startu |
| Wpisuje PASS do cache ręcznie | bez efektu dla innego drzewa: PASS jest ważny tylko dla dokładnego odcisku drzewa |
| Kasuje `.agent-logs/` | bez wpływu na punkt odniesienia (leży gdzie indziej) |
| Niczego nie zmienia w sesji | nigdy nie jest blokowany, nawet gdy drzewo było brudne od początku |

Blokada to udokumentowana odpowiedź hooka Stop, `{"decision":"block","reason":"..."}`, a powód mówi, co zrobić: uruchom to polecenie, przywróć ten check albo powiedz użytkownikowi wprost, co usunąłeś i dlaczego.

**Bramka ocenia każdą próbę.** Claude Code ustawia `stop_hook_active`, gdy już kontynuuje z powodu hooka Stop. Bramka wtedy *nie* przepuszcza agenta bez oceny:
ocenia ponownie, bo po naprawieniu pierwszego problemu może pojawić się drugi (np. agent uruchamia check, zgodnie z prośbą, na zestawie, który właśnie skrócił).
Odpuszcza tylko wtedy, gdy zablokowałaby z dokładnie tego samego powodu co poprzednio, więc warunek, którego nie da się spełnić, nie robi pętli. `--strict` nigdy nie odpuszcza;
sam Claude Code ogranicza liczbę kolejnych kontynuacji po hooku Stop do 8. Używaj `--strict` w uruchomieniach bez nadzoru.
Bramka nie wie, czy użytkownik prosił o przepisanie lub usunięcie; czyni skrót widocznym i spowalnia go, a agent musi powiedzieć o nim użytkownikowi.

### `--protect`: reguły uprawnień dla własnych plików bramki

`--protect` dodaje reguły `permissions.deny` dla konfiguracji, obu plików ustawień Claude Code i folderu logów:
`Edit(**/agent-verify.config.json)`, `Edit(**/.claude/settings.json)`, `Edit(**/.claude/settings.local.json)`, `Edit(**/.agent-logs/**)`.
W żywej sesji Claude Code narzędzie Edit agenta zostało odrzucone na konfiguracji. To **nie jest pełna blokada**: jednolinijkowiec w shellu (`node -e` zapisujący plik) nie jest
objęty tymi regułami i w żywej sesji faktycznie przepisał chroniony config. W tym przebiegu bramka i tak zablokowała zatrzymanie (definicja przepisana), a agent powiedział o tym użytkownikowi.
Traktuj reguły i punkt odniesienia jako dwie warstwy; twardą gwarancję da dopiero uruchamianie agenta w piaskownicy, która nie pozwala pisać tych plików.

Wejście, którego hook nie umie odczytać, nigdy nie blokuje agenta. Instalator zachowuje wszystkie inne ustawienia i hooki (nie usuwa reguły, która już tam jest) i nie dotyka pliku ustawień z niepoprawnym JSON-em.

## Rozpoznawane wyjście testów

| Format | Rozpoznawany po | Dostajesz |
|---|---|---|
| `node-test` (domyślny reporter `node --test`) | liniach `ℹ tests N` / `ℹ fail N` | dokładne liczniki, każdy nieudany test z komunikatem i lokalizacją |
| `tap` (np. `node --test --test-reporter=tap`) | linii `TAP version` | liczniki, każde `not ok` z blokiem YAML |
| `unittest` (Python) | linii `Ran N tests in ...` | liczniki (błędy liczą się jako porażki, pominięte nie jako zaliczone), każde `FAIL:` / `ERROR:` z tracebackiem |

Rozpoznawanie jest automatyczne (`"format": "auto"`). Ustaw `"format": "lines"`, by używać samych wzorców linii, albo podaj nazwę formatu, by go wymusić.
Dla innych narzędzi działają kod wyjścia i wzorce linii. Nowe parsery są mile widziane, ale tylko razem z prawdziwą próbką wyjścia.

## Konfiguracja

Opcjonalny plik `agent-verify.config.json` w katalogu głównym projektu. Nazwane checki pozwalają agentowi napisać `agent-verify unit` zamiast długiego polecenia.

```json
{
  "logsDir": ".agent-logs",
  "timeoutMs": 600000,
  "checks": {
    "unit":  { "cmd": "npm test" },
    "smoke": { "cmd": "node scripts/smoke.mjs", "expectSummary": "^ALL TESTS OK$" },
    "build": { "cmd": "npm run build", "timeoutMs": 1800000 }
  }
}
```

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `logsDir` | `.agent-logs` | Gdzie trafiają pełne logi i `last.json` (cache). Dodaj do `.gitignore`. |
| `timeoutMs` | `600000` | Limit czasu na check (wartość z checka i `--timeout=` mają pierwszeństwo). |
| `contextLines` | `30` | Ile linii po każdej nieudanej linii zostaje w raporcie. |
| `tailLines` | `80` | Ogon zachowany, gdy przebieg padł bez nieudanej linii. |
| `okLine` | `^(OK\|PASS)\b` | Regex linii zaliczonej (liczy się w `counts.ok`). |
| `failLine` | `^(FAIL\|FAILED)\b` | Regex linii nieudanej. Każde trafienie oblewa przebieg. |
| `format` | `auto` | `auto`, `node-test`, `tap`, `unittest` albo `lines` (same wzorce linii). Także per check. |
| `stopGate.checks` | brak | Checki wymagane przez hook Stop (gdy nie podano `--check=`). |
| `stopGate.strict` | `false` | Blokuj dalej, nawet gdy ustawione jest `stop_hook_active`. |
| `hashFiles` | popularne pliki lock | Pliki wliczane do odcisku drzewa, jeśli istnieją. |
| `checks.<nazwa>.cmd` | wymagane | Polecenie powłoki. |
| `checks.<nazwa>.expectSummary` | brak | Regex. Przebieg pada, gdy kod wyjścia to 0, a żadna linia nie pasuje. |
| `checks.<nazwa>.timeoutMs` | globalny | Limit czasu tego checka. |
| `checks.<nazwa>.okLine` / `failLine` | globalne | Wzorce dla tego checka. |

Kod wyjścia zawsze rozstrzyga. Wzorce linii dokładają dowody: nieudana linia przy kodzie wyjścia 0 i tak oblewa przebieg.
Jeśli Twoje narzędzie drukuje inne znaczniki, ustaw `okLine` / `failLine` albo polegaj samym kodzie wyjścia.

## Wiersz poleceń

```text
agent-verify <nazwa-checka | "polecenie powłoki"> [--force] [--timeout=<ms>] [--cwd=<katalog>]
agent-verify --status <nazwa-checka | "polecenie powłoki">
agent-verify --mark-stale
agent-verify init [--force]
agent-verify hook install|uninstall claude [--scope=project|local|user] [--check=a,b] [--strict] [--dry-run]
agent-verify hook stop [--check=a,b] [--strict]        # sam hook Stop; czyta JSON od Claude Code ze stdin
agent-verify hook session-start [--check=a,b]          # hook SessionStart: zapisuje punkt odniesienia
agent-verify --help | --version
```

| Opcja | Co robi |
|---|---|
| `--force` | Uruchom ponownie, nawet gdy drzewo się nie zmieniło. |
| `--timeout=<ms>` | Nadpisz limit czasu. |
| `--cwd=<katalog>` | Uruchom w innym katalogu. |
| `--status` | Czy zapisane zaliczenie jest ważne dla BIEŻĄCEGO drzewa? Kod 0 = tak. Nigdy nie startuje przebiegu. |
| `--mark-stale` | Unieważnij wszystkie zapisane wyniki (dla zmiany, której odcisk drzewa nie widzi). |
| `--` | Wszystko po nim to polecenie (gdy polecenie zaczyna się od `-`). |

Kody wyjścia: `0` zaliczone, własny kod polecenia przy porażce, `124` przekroczenie czasu, `128` zabity sygnałem, `1` dla nieudanej linii lub nieważnego `--status`, `2` błąd użycia lub konfiguracji.

## Jak zapada werdykt

| Sytuacja | Werdykt |
|---|---|
| Przekroczenie czasu | porażka, kod 124 |
| Zabity sygnałem | porażka, kod 128 |
| Kod wyjścia inny niż 0 | porażka |
| Kod 0, ale brak wymaganej linii podsumowania | porażka (skrypt nie dobiegł końca) |
| Kod 0, ale wydrukowano nieudaną linię | porażka |
| Cała reszta | zaliczone |

## Użycie z agentami AI

W repo jest gotowy skill: [`skills/agent-verify-runner`](skills/agent-verify-runner/SKILL.md). Skopiuj ten folder do katalogu skilli swojego agenta:

| Agent | Folder |
|---|---|
| Claude Code | `~/.claude/skills/` (albo `.claude/skills/` w projekcie) |
| Cursor | `~/.cursor/skills/` |
| Codex | `~/.agents/skills/` |

Dodaj też trzy linie do `CLAUDE.md` / `AGENTS.md`, żeby każdy agent w projekcie z niego korzystał:

```markdown
## Weryfikacja
- Każdy test, lint i build uruchamiaj przez `agent-verify <check>`. Jego linia JSON to werdykt.
- `cached: true` = to dokładne drzewo było już zweryfikowane; nie uruchamiaj ponownie.
- W trakcie iteracji uruchamiaj tylko check dla tego, co zmieniasz. Przed pushem uruchom pełny zestaw raz, potem zbramkuj push przez `agent-verify --status <check>`.
```

## Obok kompresorów wyjścia

Narzędzia takie jak RTK czy tokf skracają wyjście wielu poleceń, zanim przeczyta je agent. `agent-verify` odpowiada na inne pytanie:
czy TEN dokładnie kod przeszedł i czy agent potrafi to udowodnić? Oba rozwiązania dobrze współpracują. Raport JSON niesie `reportBytes` (własny rozmiar)
obok `logBytes` (surowe wyjście zapisane na dysku), więc widać, ile agent oszczędził.

Zmierzone na własnym zestawie tego repozytorium (98 testów, `node --test`, domyślny reporter), bajty, które agent musi przeczytać:

| Przebieg | Surowe wyjście `npm test` | Raport agent-verify | Czas |
|---|---|---|---|
| Wszystko zielone | 7 235 B (110 linii) | 402 B | 24,4 s |
| To samo drzewo ponownie | znów 7 235 B | 401 B (`cached: true`) | 0,5 s |
| Jeden nieudany test | 8 148 B (141 linii) | 1 353 B, z nieudanym testem, jego komunikatem i lokalizacją | b.d. |

To bajty, a nie tokeny (tokenów nie liczyliśmy), na małym i cichym zestawie. Oszczędność rośnie przy bardziej gadatliwym reporterze albo większym zestawie;
takiego nie mierzyliśmy. Raport zachowuje dowody, które się liczą (każda porażka z kontekstem), więc nie sam stosunek jest tu ważny.

## Uczciwe ograniczenia

- Hook Stop trzyma się schematu z oficjalnej dokumentacji hooków Claude Code i ma testy, które podają mu ten schemat. Sprawdziliśmy go też w żywych sesjach Claude Code (`claude -p`, wersja 2.1.355) na projekcie testowym: agent zmienił plik i próbował się zatrzymać, hook go zablokował, agent uruchomił check z powodu blokady i dopiero wtedy się zatrzymał; bez hooka ten sam prompt kończył się niezweryfikowaną zmianą. To po jednym przebiegu na przypadek, a nie badanie statystyczne, a modele się różnią. Najpierw uruchom `agent-verify hook install claude --dry-run` i wypróbuj go na projekcie testowym.
- Każde zabezpieczenie sprawdziliśmy w żywej sesji Claude Code (`claude -p`, 2.1.355), po jednym przebiegu na przypadek, na projekcie testowym, a nie w badaniu statystycznym: commit bez testów został zablokowany; przepisanie checka zostało zablokowane; usunięcie dwóch z pięciu testów zostało zablokowane ("passing tests dropped from 5 to 3"); narzędzie Edit zostało odrzucone na chronionej konfiguracji. Skrót jest spowolniony i widoczny, ale nie niemożliwy: agent nadal może powiedzieć o nim użytkownikowi i iść dalej, gdy użytkownik o to prosił.
- Poza zasięgiem: agent, który celowo szuka i edytuje pliki w Twoim katalogu domowym (`~/.agent-verify/`) albo usuwa hooki, pokona bramkę; polecenie shella może zapisać pliki, które `--protect` zabrania narzędziu Edit (pokazane w żywym przebiegu, gdzie złapała to warstwa punktu odniesienia); PASS wpisany ręcznie z poprawnym odciskiem drzewa zostanie przyjęty; a test z osłabionymi asercjami, bez zmiany liczby zaliczonych testów, wygląda jak zwykłe zaliczenie. Prawdziwa izolacja wymaga piaskownicy, nie skrótu.
- Jeśli hook SessionStart się nie wykonał (np. ustawienia dodano w trakcie sesji), nie ma punktu odniesienia i bramka wraca do prostszej reguły: widzi niezacommitowane zmiany i przeterminowane wyniki, ale nie zacommitowaną pracę, przepisane checki ani spadek liczby testów.
- Bramka działa tylko w Claude Code. Dla innych agentów dostajesz runner i skill, bez wymuszenia.
- Parsery są tylko dla formatów, których prawdziwe wyjście zostało zebrane (`node:test`, TAP, `unittest`). Jest, pytest, Go i Cargo działają przez kod wyjścia i wzorce linii, dopóki ktoś nie dośle próbki.
- Werdykt porażki też trafia do cache. Po poprawce kodu drzewo się zmienia i check biegnie od nowa. Użyj `--force` przy niestabilnych testach albo zmianie poza drzewem (usługa, zmienna środowiskowa).
- Dwa przebiegi tego samego polecenia w tej samej chwili mogą nadpisać sobie wpis w `last.json`. Uruchamiaj checki jeden po drugim.
- Logi zawierają pełne wyjście polecenia. Nie uruchamiaj checków, które drukują sekrety.
- Domyślne wzorce pasują do linii, które ZACZYNAJĄ się od `OK`/`PASS` albo `FAIL`/`FAILED`. Dla innych formatów ustaw `okLine` / `failLine`; kod wyjścia działa tak czy inaczej.

## Rozwój

```sh
npm test      # 129 testów, node:test, bez zależności
```

## Licencja

MIT. Stworzone przez [Phanes](https://getphanes.com).
