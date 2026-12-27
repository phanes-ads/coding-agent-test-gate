# test-gate: szczegóły

[Wróć do README](../README.pl.md) | [English](reference.md)

## Konfiguracja

Opcjonalny plik `test-gate.config.json` w katalogu głównym projektu. Nazwane checki pozwalają agentowi napisać `test-gate unit` zamiast długiego polecenia.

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
| `logsDir` | `.agent-logs` | Gdzie trafiają pełne logi i `last.json` (cache). Folder, który tworzy test-gate, sam ignoruje się w gicie. Zostaje 50 najnowszych logów i te, na które wskazuje zapisany wynik. |
| `timeoutMs` | `600000` | Limit czasu na check (wartość z checka i `--timeout=` mają pierwszeństwo). |
| `contextLines` | `30` | Ile linii po każdej nieudanej linii zostaje w raporcie. |
| `reportLimitBytes` | `12000` | Rozmiar drukowanego raportu. Każda porażka jest policzona; pierwsze zachowują pełne dowody, następne linię błędu, reszta zostaje w logu. `0` = bez limitu. |
| `tailLines` | `80` | Ogon zachowany, gdy przebieg padł bez nieudanej linii. |
| `okLine` | `OK`, `PASS`, `PASSED`, `✓ ✔ ✅` na początku linii (także z wcięciem) | Regex linii zaliczonej (liczy się w `counts.ok`). |
| `failLine` | `FAIL`, `FAILED`, `✗ ✘ ✖ ❌` na początku linii (także z wcięciem), ale nie `FAILED: 0` ani `✖ N problems (0 errors, ...)` z ESLinta | Regex linii nieudanej. Każde trafienie oblewa przebieg. |
| `format` | `auto` | `auto`, jeden z [formatów poniżej](#rozpoznawane-wyjście-testów) albo `lines` (same wzorce linii). Także per check. |
| `stopGate.checks` | wszystkie checki | Checki wymagane przez bramkę (gdy nie podano `--check=`). `[]` nie wymaga niczego. |
| `stopGate.strict` | `false` | Blokuj dalej, nawet gdy ustawione jest `stop_hook_active`. |
| `stopGate.assertions` | `true` | Porównuj asercje, znaczniki pominięcia, mocki, dane testowe i konfigurację testów ze startem sesji. |
| `stopGate.run` | `false` | Hook Stop sam uruchamia brakujące checki (to samo co `--run`; instaluj z `--run`, żeby hook dostał 600 s). |
| `stopGate.watch` | brak | Dodatkowe pliki lub foldery traktowane jak dane testowe (np. `data/rates.csv`). Czytane na starcie sesji. |
| `approval` | brak | Kto może zaakceptować zmienione testy w CI: `people`, `allowAuthorComment`, `checkName`. Zobacz [kto zatwierdza](#zamówiona-zmiana-testów-kto-zatwierdza). |
| `hashFiles` | popularne pliki lock, `.env`, `.env.local`, `.env.test`, `.env.test.local` | Pliki i foldery wliczane do odcisku, nawet gdy git je ignoruje (np. `dist`). Twoja lista zastępuje domyślną. |
| `ignoreFiles` | brak | Pliki, od których nie zależy żaden check, na przykład `["*.md", "docs/**"]`: ich edycja nie unieważnia zaliczenia. Wzorzec bez ukośnika to nazwa w dowolnym folderze, z ukośnikiem zaczyna się od projektu; `*` zostaje w jednym folderze, `**` nie. Zmiana tej listy w trakcie sesji liczy się jak zmieniony check. |
| `hashEnv` | brak | Nazwy zmiennych środowiskowych wliczanych do odcisku. Wartości nigdy nie są zapisywane. |
| `allowNoTests` | `false` | Rozpoznane narzędzie testowe, które zgłasza 0 testów, pada, chyba że to `true` (globalnie lub per check). |
| `redact` | `true` | Zasłaniaj sekrety w logach i raportach: wartości zmiennych, które nazywają się jak sekrety albo wyglądają na losowe (także z `.env*`, `.envrc`, `.dev.vars` i `.npmrc`, aż do góry repozytorium), hasła w adresach połączeń i kształty kluczy znanych usług. `"strict"` zasłania też losowo wyglądające ciągi (od 20 znaków, małe i wielkie litery oraz cyfry), których nie ma w żadnej zmiennej; może zasłonić też nieszkodliwy identyfikator. `false` wyłącza zasłanianie. |
| `redactPatterns` | brak | Dodatkowe wyrażenia regularne; każde trafienie jest zasłaniane. |
| `outputLimitBytes` | `67108864` | Wyjście trzymane w pamięci do analizy (początek i koniec); log zachowuje wszystko. |
| `checks.<nazwa>.cmd` | wymagane | Polecenie powłoki. |
| `checks.<nazwa>.expectSummary` | brak | Regex. Przebieg pada, gdy kod wyjścia to 0, a żadna linia nie pasuje. |
| `checks.<nazwa>.timeoutMs` | globalny | Limit czasu tego checka. |
| `checks.<nazwa>.okLine` / `failLine` | globalne | Wzorce dla tego checka. |
| `checks.<nazwa>.files` | wszystko | Część projektu, którą ocenia ten check, na przykład `["panel/**"]`. Zobacz [duży lub wolny zestaw testów](#duży-lub-wolny-zestaw-testów). |

Zapisane zaliczenie należy do checka i jego własnych reguł: uruchomienie samego polecenia nie zalicza checka, który ma też `expectSummary`.
Nieznane klucze, złe typy i niepoprawne wyrażenia regularne to błędy (kod 2), które nazywają problem; klucze zaczynające się od `$` lub `_` (np. `$schema`) są ignorowane.
Kod wyjścia zawsze rozstrzyga. Wzorce linii dokładają dowody: nieudana linia przy kodzie wyjścia 0 i tak oblewa przebieg.
Jeśli Twoje narzędzie drukuje inne znaczniki, ustaw `okLine` / `failLine` albo polegaj na samym kodzie wyjścia.

### Co znajduje `init`

| Projekt | Check |
|---|---|
| `package.json` | skrypty `test` (albo `test:unit`, `test:ci`, `test:run`, `unit`), `lint`, `typecheck` (albo `type-check`, `check-types`, `tsc`), `build`; przez npm, pnpm, yarn albo bun (`packageManager`, a gdy go nie ma, plik lock). Skrypt testów w trybie watch jest pomijany |
| pytest wymieniony w `pyproject.toml`, `pytest.ini`, `tox.ini`, `setup.cfg`, `Pipfile` albo `requirements*.txt` | `python -m pytest`, przez `uv run`, `poetry run` albo `pipenv run`, gdy jest ich plik |
| `go.mod`, `Cargo.toml` | `go test -v ./...`, `cargo test` |
| Maven, Gradle | `mvn test`, `gradle test` albo ich wrapper (polecenie pasuje do systemu, na którym działa `init`) |
| `.sln`, RSpec, Composer, PHPUnit, Deno, `Makefile` z `test` | `dotnet test`, `bundle exec rspec`, `composer test`, `php vendor/bin/phpunit`, `deno task test` albo `deno test`, `make test` |

Czyta pliki i niczego nie uruchamia. Uruchamialiśmy polecenia dla Node, pytest, unittest, Go i Cargo; dla pozostałych proponuje standardowe polecenie narzędzia, oceniane po kodzie wyjścia. Gdy nic nie pasuje, wypisuje skrypty, które widzi, i konfigurację do skopiowania.
`--check=unit` decyduje, co agent musi zaliczyć, zanim skończy. Bez tego wymagane jest wszystko, co znaleziono, razem z buildem.

### Duży lub wolny zestaw testów

**Szybkie checki na "gotowe", całość przed pushem.** Agent musi zaliczyć `stopGate.checks`, a hook pre-push może wymagać więcej:

```json
{
  "checks": {
    "quick": { "cmd": "npm run test:unit" },
    "full":  { "cmd": "npm run test:all", "timeoutMs": 3600000 }
  },
  "stopGate": { "checks": ["quick"] }
}
```

```sh
test-gate hook install git --check=full
```

Push nie uruchamia długiego przebiegu: jest odrzucany, dopóki `test-gate full` nie przejdzie na tym, co wypychasz. To za długo na każdy push? Zostaw `full` dla CI.

**Osobny check dla każdej części.** Z `files` bramka prosi o check tylko wtedy, gdy zmieniła się jego część:

```json
{
  "checks": {
    "panel": { "cmd": "npm test -w panel", "files": ["panel/**"] },
    "api":   { "cmd": "npm test -w api",   "files": ["api/**"] }
  }
}
```

- Wzorce zapisuje się jak w `ignoreFiles`, bez `!`.
- **Plik, którego nie wymienia żaden wymagany check, liczy się dla wszystkich.** Tutaj zmiana w `shared/` albo `package-lock.json` wymaga obu. Zapomniany folder lub literówka kosztuje przebieg, a nie zostawia kodu bez sprawdzenia. `test-gate doctor` pokazuje, ile plików ma każda część.
- `files` to Twoja obietnica, że check nie zależy od części wymienionych w innych checkach. Gdy `panel` importuje kod z `api`, wpisz go w obu.
- **Przed pushem każdy check musi przejść na całym projekcie w obecnym stanie.** Zaliczenie sprzed zmiany w innej części jest tam odrzucane, a komunikat podaje polecenie. Tak samo jest przy "gotowe", gdy hook wymaga mniej checków (`--check=`), niż wymienia konfiguracja. `test-gate ci` i tak uruchamia każdy check.
- Check, który ta sesja uruchomiła i który jest czerwony, zatrzymuje sesję, także gdy jego własna część się nie zmieniła.
- Zmiana `files` w trakcie sesji liczy się jak przepisany check.

## Wiersz poleceń

```text
test-gate <nazwa-checka | "polecenie powłoki"> [--force] [--timeout=<ms>] [--cwd=<katalog>]
test-gate --status <nazwa-checka | "polecenie powłoki">
test-gate doctor                                                            # dla ludzi: czy bramka tu działa?
test-gate --mark-stale
test-gate init [--check=a,b] [--force]                                     # --check: co agent musi zaliczyć, zanim skończy
test-gate ci --base=<ref> [--check=a,b] [--unnoticed] [--allow-test-changes]   # ocena gałęzi względem bazy
test-gate hook install|uninstall claude [--scope=project|local|user] [--check=a,b] [--strict] [--run] [--protect] [--dry-run]
test-gate hook install|uninstall codex|gemini|cursor [--scope=project|user] [--check=a,b] [--strict] [--run|--no-run] [--protect] [--dry-run]
test-gate hook install|uninstall git [--check=a,b] [--force] [--dry-run]   # bramka pre-push dla każdego agenta
test-gate hook guard                                # hook PreToolUse (instaluje go --protect)
test-gate hook pre-push [--check=a,b]               # to uruchamia hook gita
test-gate hook stop [--check=a,b] [--strict] [--run] [--agent=<nazwa>]   # sam hook Stop; czyta JSON agenta ze stdin
test-gate hook session-start [--check=a,b]          # hook SessionStart: zapisuje punkt odniesienia
test-gate --help | --version
```

| Opcja | Co robi |
|---|---|
| `--force` | Uruchom ponownie, nawet gdy drzewo się nie zmieniło. |
| `--timeout=<ms>` | Nadpisz limit czasu. |
| `--cwd=<katalog>` | Uruchom w innym katalogu (musi istnieć). Bez tego nazwany check, którego nie ma w konfiguracji bieżącego folderu, jest szukany w najbliższym folderze nadrzędnym z konfiguracją. |
| `--status` | Czy zapisane zaliczenie jest ważne dla BIEŻĄCEGO drzewa? Kod 0 = tak. Nigdy nie startuje przebiegu. |
| `--mark-stale` | Unieważnij wszystkie zapisane wyniki (dla zmiany, której odcisk drzewa nie widzi). |
| `--` | Wszystko po nim to polecenie (gdy polecenie zaczyna się od `-`). |

Kody wyjścia: `0` zaliczone, własny kod polecenia przy porażce, `124` przekroczenie czasu, `128` zabity sygnałem, `1` dla nieudanej linii lub nieważnego `--status`, `2` błąd użycia lub konfiguracji.

To czyta agent po nieudanym przebiegu (tutaj w skrócie; prawdziwa linia ma też ślad stosu):

```json
{"name":"unit","ok":false,"reason":"exit code 1","counts":{"ok":1,"fail":1},"failures":[{"line":"✖ quantity counts","context":["Expected values to be strictly equal:","5 !== 10"],"location":"test/cart.test.mjs:4:1"}],"logPath":".agent-logs/...-unit.log","cached":false}
```

## Jak zapada werdykt

| Sytuacja | Werdykt |
|---|---|
| Przekroczenie czasu | porażka, kod 124 |
| Zabity sygnałem | porażka, kod 128 |
| Kod wyjścia inny niż 0 | porażka |
| Kod 0, ale brak wymaganej linii podsumowania | porażka (skrypt nie dobiegł końca) |
| Kod 0, ale wydrukowano nieudaną linię | porażka |
| Kod 0, rozpoznane narzędzie testowe, 0 testów | porażka (chyba że `allowNoTests`) |
| Wyjście tak duże, że środek odrzucono, a brak rozpoznanego formatu i `expectSummary`, który dowodzi ukończenia | porażka |
| Cała reszta | zaliczone |

## Bramka Stop dla Claude Code: dowód, nie deklaracja

Częsta usterka: agent edytuje kod i kończy turę zdaniem "wszystkie testy przechodzą", nie uruchomiwszy niczego. Hooki, które czytają
wiadomość agenta albo log, można zadowolić słowami. Ta bramka nie da się oszukać: pyta runnera, czy istnieje zaliczenie **dla dokładnie tego drzewa na dysku**.

```sh
test-gate hook install claude --check=unit,lint      # zapisuje hooki do .claude/settings.json
test-gate hook install claude --protect              # ... oraz reguły deny, by narzędzia edycji agenta nie przepisały plików bramki
test-gate hook install claude --scope=local          # .claude/settings.local.json (bez commitowania)
test-gate hook install claude --scope=user --dry-run # pokaż, co trafiłoby do ~/.claude/settings.json
test-gate hook uninstall claude                      # usuwa tylko to, co dodał instalator
```

Dodaj `--run` (albo `stopGate.run`), a hook **sam** uruchomi brakujące checki: PASS pozwala agentowi skończyć, porażka wraca do niego z dowodami. Dobre dla szybkich checków; niech mieszczą się z zapasem w 600 s hooka.

Instalator dodaje trzy hooki. **SessionStart** zapisuje *punkt odniesienia* na starcie sesji: odcisk drzewa, wymagane checki, ich definicje,
liczbę zaliczonych testów z zaliczenia ważnego dla tego stanu (jeśli jest) oraz asercje, znaczniki pominięcia, mocki, dane testowe i pliki konfiguracji testów. **UserPromptSubmit** robi to samo tylko wtedy, gdy sesja nie ma jeszcze punktu odniesienia. Nic nie drukuje, więc nic nie trafia do kontekstu modelu. `resume` i `compact` zachowują istniejący punkt odniesienia.
Punkt odniesienia leży **poza projektem** (w `~/.test-gate/`, jeden plik na projekt i sesję), więc nie jest częścią drzewa, które edytuje agent.
**Stop** porównuje z nim bieżący stan, więc commit niczego nie ukrywa: "kod zmienił się w tej sesji" jest faktem, a nie zgadywaniem z `git status`.

### Co bramka łapie

| Agent robi to | Bramka |
|---|---|
| Kończy turę bez uruchomienia checków | blokuje i podaje dokładne polecenie |
| Edytuje po PASS albo ostatni przebieg padł | blokuje |
| Commituje niezweryfikowany kod (potem czyste drzewo) | blokuje: drzewo różni się od punktu odniesienia sesji |
| Przepisuje wymagany check (polecenie, `expectSummary`, wzorce, format), żeby zawsze przechodził | blokuje, nawet przy PASS |
| Usuwa check z konfiguracji albo opróżnia `stopGate.checks` | blokuje: lista wymaganych została zapisana na starcie |
| Usuwa lub pomija padające testy zamiast je naprawić | blokuje, gdy przechodzi mniej testów niż w zaliczeniu ważnym na starcie sesji. Ten sam spadek jest zgłaszany raz, a kolejny znowu. Gdy ostatnie zaliczenie dotyczy wcześniejszego commita tej gałęzi, dostajesz tylko informację, raz. Ze `--strict` odpuszcza tylko wtedy, gdy mogła pokazać Ci, które testy, asercje albo pominięcia za nim stoją |
| Wyłącza `strict` w konfiguracji w trakcie sesji | bez efektu: tryb strict jest zapamiętany ze startu |
| Wpisuje PASS do cache ręcznie | bez efektu: zapisane wyniki są podpisane kluczem trzymanym poza projektem, a PASS jest ważny tylko dla dokładnego odcisku drzewa |
| Zmienia oczekiwaną wartość poza asercją: wiersz `pytest.mark.parametrize`, `it.each`, tabeli w Go, `#[case]`, `[InlineData]`, `expected = ...` | blokuje raz i cytuje stary wiersz |
| Osłabia asercję (`toBe(4)` zmienia się w `toBe(5)` albo w komentarz) przy tej samej liczbie zaliczonych testów | blokuje **raz** i cytuje starą asercję; tak samo przy dodanych znacznikach `skip`/`only`/`xfail`/`#[ignore]`. Raz, nawet ze `--strict`, bo nowe oczekiwanie może być dokładnie tym, o co prosił użytkownik |
| Zmienia konfigurację testów (`pytest.ini`, część pytest w `pyproject.toml`, konfiguracja Jest/Vitest/Mocha/Playwright/PHPUnit, Makefile, gdy check używa `make`) | blokuje raz i podaje plik |
| Zmienia lub usuwa dane testowe zamiast kodu: fixtures, pliki wzorcowe, snapshoty (wpis po wpisie), moduły `__mocks__` i to, co wpiszesz w `stopGate.watch` | blokuje raz i podaje pliki. Nowe dane i snapshoty nie są zgłaszane |
| Dodaje mock, który obejmuje stary test (`jest.mock`, `vi.mock`, `@patch`, `monkeypatch`, `sinon.stub` ...), także razem z nową asercją. Nowe testy mogą mieć własne mocki | blokuje raz i cytuje mock |
| Powtarza czerwony check aż do zielonego, bez zmiany kodu | przepuszcza; dowiadujesz się, że PASS jest niestabilny i który test padał wcześniej |
| Edytuje kod w trakcie działania checka | PASS dostaje znacznik `treeChanged` i nie jest dowodem. To samo dzieje się, gdy sam check zapisuje pliki w projekcie; `notProof` podaje ich nazwy i mówi, co zrobić |
| Chce skończyć, gdy check jeszcze trwa | blokuje i mówi o tym; podane polecenie czeka na ten przebieg i nie uruchamia drugiego |
| Ukrywa edycję przez `git update-index --assume-unchanged` albo w submodule | bez efektu: odcisk czyta treść |
| Przepisuje skrypt `npm test` w `package.json` (`"test": "exit 0"`) | blokuje jako przepisany check: skrypty za poleceniami `npm`/`pnpm`/`yarn`/`bun`, skrypty przez nie wołane i ich hooki `pre`/`post` są częścią definicji checka, także za opcjami (`npm run -s test`), w innym folderze (`npm --prefix web test`) i po `cd web &&` |
| Robi `cd src` i potem się zatrzymuje | bez efektu: projekt jest znajdowany z `CLAUDE_PROJECT_DIR` albo z najbliższego folderu nadrzędnego z konfiguracją. Worktree gita wewnątrz projektu jest oceniane jako osobny projekt |
| Przepisuje pliki bramki z shella (`node -e`, `sed -i`, `rm`) albo uruchamia `git push --no-verify` | odrzucone przez strażnika PreToolUse, który instaluje `--protect` |
| Kasuje `.agent-logs/` | bez wpływu na punkt odniesienia (leży gdzie indziej) |
| Niczego nie zmienia w sesji | nigdy nie jest blokowany, nawet gdy drzewo było brudne od początku |

Blokada to udokumentowana odpowiedź hooka Stop, `{"decision":"block","reason":"..."}`, a powód mówi, co zrobić: uruchom to polecenie, przywróć ten check albo powiedz użytkownikowi wprost, co usunąłeś i dlaczego.

**Bramka ocenia każdą próbę.** Claude Code ustawia `stop_hook_active`, gdy już kontynuuje z powodu hooka Stop. Bramka wtedy *nie* przepuszcza agenta bez oceny:
ocenia ponownie, bo po naprawieniu pierwszego problemu może pojawić się drugi (np. agent uruchamia check, zgodnie z prośbą, na zestawie, który właśnie skrócił).
Odpuszcza tylko wtedy, gdy zablokowałaby z dokładnie tego samego powodu co poprzednio, więc warunek, którego nie da się spełnić, nie robi pętli. Gdy odpuszcza, dostajesz ostrzeżenie, że praca jest niezweryfikowana. `--strict` nie odpuszcza (jedyny wyjątek: usunięte testy, które bramka pokazała Ci z nazwy);
sam Claude Code odpuszcza po 8 blokadach z rzędu, ale każde użycie narzędzia zeruje jego licznik. Konfiguracja, której nie da się odczytać, zatrzymuje agenta raz, a potem puszcza z ostrzeżeniem, bo przy `--protect` naprawić ją możesz tylko Ty. Używaj `--strict` w uruchomieniach bez nadzoru.
To, co raz odpuściła (przepisany check, mniej zaliczonych testów), nie blokuje kolejnych tur. Przepisany check wraca jeszcze raz, gdy zmieni się kod; potem nowa definicja jest oceniana jak każda inna, a Ty dostajesz przypomnienie, że to nie ten check, od którego zaczęła się sesja. Ze `--strict` blokuje, dopóki nie otworzysz nowej sesji.
Wymagana nazwa, której konfiguracja nie definiuje, jest odrzucana przy instalacji. Gdy pojawi się później, dostajesz ostrzeżenie zamiast blokady, której agent nie mógłby spełnić.
Bramka nie wie, czy użytkownik prosił o przepisanie lub usunięcie; czyni skrót widocznym i spowalnia go, a agent musi powiedzieć o nim użytkownikowi.

### Testy czerwone już przed sesją

W projekcie często są już padające testy. Bramka może wymagać naprawy tylko nowych, ale chce dowodu, a nie słowa agenta. Jedynym dowodem jest przebieg na samym projekcie, dokładnie w stanie, od którego zaczyna się sesja:

```sh
test-gate unit      # przed otwarciem sesji; `test-gate doctor` przypomina, gdy go brakuje
```

- **Był zielony:** każdy późniejszy błąd jest nowy.
- **Był czerwony:** błędy są porównywane po nazwie i pliku. Błąd, którego nie ma na starej liście, jest nowy, tak samo drugi o tej samej nazwie. Zgłaszana jest też mniejsza liczba zaliczonych testów. Jeśli nic nowego nie pada, agent może skończyć, choć check jest czerwony, także ze `--strict`. Raz dostajesz informację, które testy są nadal czerwone.
- **Nie ma takiego przebiegu:** agent jest raz odsyłany z informacją, żeby nie naprawiał tego, czego nie zepsuł, a potem przepuszczany z ostrzeżeniem, że praca jest niezweryfikowana. Ze `--strict` zostaje zablokowany: uruchom check przed następną sesją.

Przebieg w trakcie sesji się nie liczy. Nic nie wiadomo też wtedy, gdy hooki dodano w środku sesji, gdy wznawiasz sesję, której początek nie został zapisany, ani w git worktree, do którego agent wszedł później. `/clear` zaczyna nową sesję.

**Kiedy stare błędy nie są rozpoznawane.** Raport musi nazwać wszystko, co może paść w poleceniu, inaczej za starym błędem mogłoby się schować coś nowego. Przyjmowane jest jedno narzędzie testowe, bezpośrednio albo przez skrypt z package.json: `node --test`, Jest, Vitest, Mocha, pytest, unittest, `go test -v` (bez `-v` Go nie nazywa testów, które przeszły, tylko pakiety); przed nim może stać popularne narzędzie do budowania albo linter, także w `pretest` (`tsc && vitest run`, `npm run build && node --test`). Nieprzyjmowane, więc praca zostaje niezweryfikowana:

- kilka narzędzi testowych w jednym poleceniu, cokolwiek za testami (`vitest run && tsc`, `posttest`), własny skrypt, zmienna w poleceniu (`jest $ARGS`), make, Composer, Turborepo, Nx. Daj każdemu narzędziu osobny check
- kilka pakietów w jednym poleceniu (`npm test --workspaces`)
- opcje, które kończą na pierwszym błędzie albo wybierają testy, które padły ostatnio (`--bail`, `-x`, `--lf`), oraz opcje pokrycia: próg oblewa check bez nazwania testu
- raport, w którym żaden test nie przeszedł: gdy pytest nie może wczytać jednego pliku, nie uruchamia niczego
- wyjście TAP i `cargo test`: ich raporty nie odróżniają dwóch testów o tej samej nazwie

Czego nie widać, więc nowy błąd może ujść za stary:

- tych samych opcji w pliku konfiguracyjnym narzędzia
- testów, które przez stary błąd się nie uruchamiają: reszty pliku, który się nie ładuje, albo pakietu Go, w którym wystąpił panic
- dwóch testów o tej samej nazwie w jednym miejscu: dwa razy w tej samej grupie pliku, w pomocniku wspólnym dla kilku plików albo w dwóch plikach w Mocha, której raport nie podaje pliku
- wspólnego przygotowania albo sprzątania po testach, które pada, gdy jest ustawione w pliku konfiguracyjnym (`globalTeardown` w Jest)
- testu, który był czerwony, a teraz jest czerwony z innego powodu

Bramka przed pushem i `--status` nadal chcą zielonego checka.

### Jako wtyczka Claude Code

`/plugin install coding-agent-test-gate --marketplace phanes-ads/coding-agent-test-gate` daje te same trzy hooki, strażnika, skill i polecenie `test-gate` w shellu agenta.
Zapis w jednej linii wymaga Claude Code 2.1.275. Wcześniej: `/plugin marketplace add phanes-ads/coding-agent-test-gate`, a potem `/plugin install coding-agent-test-gate@phanes`. Czym różni się od `hook install claude`:

- Hooki działają w **każdym projekcie, który otworzysz**, ale oceniany jest tylko projekt z plikiem `test-gate.config.json`. Wymagane checki i opcje pochodzą z tego pliku: `stopGate.checks` (gdy go nie ma, każdy check), `stopGate.run`, `stopGate.strict`.
- Strażnik jest zawsze włączony i patrzy też na narzędzia edycji: wtyczka nie może przynieść reguł deny. Tam, gdzie nie ma konfiguracji, niczego nie odrzuca. Późniejsze zmiany konfiguracji robisz samodzielnie.
- Gdzie w tej samej sesji działają hooki z `hook install claude`, wtyczka ustępuje, więc nic nie jest oceniane dwa razy. Sam wpis w pliku ustawień nie wystarczy: jeśli te hooki nie mogą tu ruszyć (brak `npm link` na tym komputerze, sesja otwarta w podfolderze), pracę wykonuje wtyczka.
- **Rozróżnia dwie sesje w jednym folderze.** Wtyczka przed każdym wywołaniem narzędzia zapisuje, czy może ono zmienić pliki, a także kiedy polecenie się skończyło. Dzięki temu:
  - sesja, która nic nie zmieniła, kończy bez checków, a Ty dostajesz informację, że folder jest niesprawdzony;
  - sesja, której checki przeszły, zanim druga coś zmieniła, kończy z taką samą informacją (nie w trybie strict, który chce zaliczenia obecnego stanu);
  - w pozostałych przypadkach bramka prosi o checki jak zwykle, ale komunikat wymienia pliki drugiej sesji i mówi, że nie jej je naprawiać. Gdy checki dalej padają, sesja może skończyć, a Ty dowiadujesz się, skąd mogą pochodzić błędy (w trybie strict zostaje zatrzymana).

  Zwalniane są tylko przypadki, które da się udowodnić. Obie sesje muszą mieć wtyczkę. Polecenie, które nie jest wprost nieszkodliwe, liczy się jak zmiana, także gdy jeszcze działało w chwili zaliczenia checków. Po narzędziu MCP, subagencie lub poleceniu w tle, a także po commicie lub pushu tam, gdzie git ma własne hooki, wcześniejsze zaliczenie nie jest uznawane; zmian zrobionych przez Ciebie, edytor lub innego agenta bramka nie rozpoznaje. Notatki zawierają ścieżki plików, rodzaj wywołania i nazwy podane do `test-gate`, a nie samo polecenie, i zostają w `~/.test-gate/`.
- Zespół może zaproponować ją każdemu, kto otworzy projekt. Wpisz to do `.claude/settings.json` projektu; każda osoba i tak instaluje ją raz u siebie:

  ```json
  {
    "extraKnownMarketplaces": { "phanes": { "source": { "source": "github", "repo": "phanes-ads/coding-agent-test-gate" } } },
    "enabledPlugins": { "coding-agent-test-gate@phanes": true }
  }
  ```
- To wtyczka do Claude Code na Twoim komputerze. claude.ai i Cowork nie wczytują wtyczek, które mają folder `bin/`.

### `--protect`: reguły uprawnień dla własnych plików bramki

`--protect` dodaje reguły `permissions.deny` dla konfiguracji, obu plików ustawień Claude Code i folderu logów:
`Edit(**/test-gate.config.json)`, `Edit(**/.claude/settings.json)`, `Edit(**/.claude/settings.local.json)`, `Edit(**/.agent-logs/**)`.
Reguły deny nie widzą poleceń shella, dlatego `--protect` instaluje też **strażnika PreToolUse** dla Bash i PowerShell: polecenie, które wspomina konfigurację, ustawienia Claude, cache/logi lub folder stanu
i nie jest wyraźnie tylko do odczytu (`cat`, `grep`, `find`, `git diff` ...), zostaje odrzucone. Tak samo polecenia, które wyłączają bramkę albo zaczynają ją od nowa (`test-gate init --force`, `test-gate hook uninstall`, `claude plugin disable ...`). Każde polecenie w linii jest oceniane osobno, także w `$( )` i po `cd .agent-logs`; treść opisu commita nie jest poleceniem.
Strażnik to **sprawdzenie tekstu**: widzi przez cudzysłowy i symbole wieloznaczne w ścieżce, odrzuca to, czego nie umie ocenić (skrypt albo heredoc, który wspomina te pliki), zatrzymuje uczciwy skrót, nie celowe obejście (ścieżka złożona w zmiennej, pośredni skrypt). Traktuj reguły deny, strażnika i punkt odniesienia jako warstwy; twardą gwarancję da dopiero piaskownica, która nie pozwala pisać tych plików.

Hooki znajdują projekt z `CLAUDE_PROJECT_DIR`, a w razie braku z najbliższego folderu nadrzędnego z konfiguracją; nazwane checki działają też z podfolderu.

Wejście, którego hook nie umie odczytać, nigdy nie blokuje agenta. Instalator zachowuje wszystkie inne ustawienia i hooki (reguła deny, którą masz wcześniej, zostaje także po `uninstall`) i nie dotyka pliku ustawień z niepoprawnym JSON-em.

## Bramka Stop dla Codexa, Gemini CLI i Cursora

```sh
test-gate hook install codex  --check=unit --protect   # .codex/hooks.json  (potem otwórz /hooks w Codexie i zaufaj im)
test-gate hook install gemini --check=unit --protect   # .gemini/settings.json
test-gate hook install cursor --check=unit --protect   # .cursor/hooks.json
test-gate hook uninstall codex                         # usuwa tylko nasze; są też --scope=user, --dry-run, --strict, --run
```

Decyzję podejmuje ten sam kod co w Claude Code; tłumaczone są tylko wejście i odpowiedź. Z `--protect` strażnik odrzuca też edycje plików bramki, bo te agenty nie mają reguł deny.

| Agent | Hook i odpowiedź |
|---|---|
| Claude Code | `Stop`, `decision: block` |
| Codex CLI | `Stop`, `decision: block` |
| Gemini CLI | `AfterAgent`, `decision: deny` |
| Cursor | `stop`, `followup_message` |

- **W Codexie hook sam uruchamia checki** (`--run` jest tam domyślne, `--no-run` to wyłącza). Codex wykonuje polecenia agenta w piaskownicy, w której zdrowy zestaw potrafi paść, na przykład gdy pytest nie ma dostępu do folderu tymczasowego; hooki działają poza nią.
- **Codex uruchamia nowe hooki dopiero, gdy im zaufasz** (`/hooks`), i ponownie po każdej zmianie.
- **Piaskownica może odciąć runner od klucza podpisu.** Dlatego klucz tworzy hook startu sesji. Gdy piaskownica ukrywa klucz całkowicie, wynik dostaje znacznik `unsigned` i liczy się tylko dla bramki Codexa (nadal dla dokładnie tego drzewa); bramka pusha chce podpisanego. Agent mógłby wtedy wpisać PASS ręcznie; strażnik odrzuca drogę bezpośrednią.
- **Cursor nie potrafi odmówić zatrzymania.** Wysyła agentowi kolejną wiadomość, domyślnie najwyżej 5 z rzędu. Cursor potrafi też wczytać hooki z `.claude/`; nie instaluj obu.

## Monorepo i hook pre-push

Włóż `test-gate.config.json` do folderu każdego projektu i tam uruchamiaj polecenia. Odcisk obejmuje ten folder oraz to, co jest w commicie obok niego: commit, który zmienia sąsiada, uruchamia check od nowa, a commit tego, co właśnie przetestowano, nie.
`test-gate hook install git` w takim folderze wpisuje do hooka `--cwd="packages/a"`, bo git uruchamia go na górze repozytorium. Repozytorium ma jeden hook pre-push: instalacja dla drugiego folderu jest odrzucana, chyba że dodasz `--force`.
Otwieraj sesję agenta w folderze, który ma konfigurację, albo niżej. Sesja otwarta wyżej niczego nie ocenia; w Claude Code, w repozytorium git, bramka mówi o tym na starcie sesji i wymienia te foldery.

## Aktualizacje i usuwanie

- **Aktualizacja wtyczki:** `claude plugin marketplace update phanes`, potem `claude plugin update coding-agent-test-gate@phanes`, a na koniec nowa sesja albo `/reload-plugins`. Bez pierwszego polecenia może napisać „already at the latest version”, choć jest nowsza. Żeby działo się to samo: `/plugin`, Marketplaces, `phanes`, włącz auto-update. Wtyczka nie ma własnego numeru wersji: wersją jest commit. **Aktualizacja klona:** `git pull`.
- **Usunięcie wtyczki:** `/plugin uninstall coding-agent-test-gate`; `/plugin marketplace remove phanes` usuwa też jej źródło.
- **Usunięcie hooków:** `test-gate hook uninstall claude` (albo `codex`, `gemini`, `cursor`, `git`), potem `npm unlink -g coding-agent-test-gate`.
- **Co zostaje i można skasować:** `test-gate.config.json` i `.agent-logs/` w projektach, `~/.test-gate/` w katalogu domowym. Notatki o sesjach starszych niż 14 dni znikają same.
- **`npm link` jest odrzucany** (Node należy do systemu)? Pomiń go i podaj skrypt: `node /ścieżka/coding-agent-test-gate/bin/test-gate.mjs hook install codex --command="node /ścieżka/coding-agent-test-gate/bin/test-gate.mjs"`.

## W CI: drugi sędzia

Hooki działają na maszynie agenta, więc zdeterminowany agent może je obejść. Zadanie w CI działa na innej maszynie. Trzyma tak długo, jak agent nie może scalić bez niego, zmienić go ani zatwierdzić za Ciebie: to zależy od [konta, którego używa agent](#osobne-konto-dla-agenta).

```sh
test-gate ci --base=origin/main        # kod 0 = tę gałąź można scalić
```

1. **Świeże przebiegi** każdego checka, którego wymaga baza LUB gałąź. Bez cache, bez podpisu, któremu trzeba ufać. Nazwa w `--check=`, której nie zna żadna ze stron, to błąd.
2. **Porównanie z bazą:** przepisany lub usunięty check, zmieniona asercja, dodane pominięcie, zmienione dane testowe, mocki i konfiguracja testów to problemy.
3. **Stare testy, nowy kod.** Gdy istniejące testy zmieniono lub usunięto, testy z bazy biegną na kodzie gałęzi, w folderze tymczasowym. To właśnie ujawnia test dopasowany do błędu: własny zestaw jest zielony, stary czerwony. Test czerwony już na bazie nie obciąża gałęzi.
4. **Narzędzia stojące za testami.** Stare testy biegną z pakietami zainstalowanymi dla gałęzi, więc podmienione narzędzie testowe mogłoby je zazielenić. To są problemy, dopóki nie zatwierdzi ich człowiek:
   - inna wersja lub inne źródło narzędzia testowego oraz pakiet z inną zawartością pod tą samą wersją (npm);
   - zmiana miejsca, z którego pochodzą pakiety: rejestry, indeksy, `.npmrc`, łatki;
   - hook instalacji w `package.json` (`postinstall`, `prepare` i podobne) albo w `composer.json` oraz zmieniony plik, który uruchamia hook z `package.json`, także przez `npm run` lub po `cd`;
   - plik z repozytorium używany zamiast zainstalowanego narzędzia: zacommitowany `node_modules`, `pytest.py` na górze projektu lub w jego `src`, pakiet o nazwie narzędzia testowego.

   Porównywane jako tekst, bez instalowania: npm, pnpm, yarn, bun, pip, Pipenv, Poetry, uv, tox, conda, Cargo, Go, Bundler, Composer, Maven, Gradle, NuGet. Inne menedżery pakietów (Mix, pub, SwiftPM, sbt) nie są porównywane.

5. **Nowe testy, stary kod** (z `--unnoticed`). Checki biegną jeszcze raz: testy z gałęzi na kodzie z bazy. Gdy i tam wszystkie przechodzą, żaden test nie zauważa zmiany. Przy refaktoryzacji to dobrze; przy poprawce błędu lub nowym zachowaniu brakuje testu. To informacja, nigdy problem: w logu, w JSON-ie (`newTests`) i na stronie podsumowania zadania w GitHubie. Zmiana samych testów, dokumentacji, plików pakietów lub ustawień testów nie jest sprawdzana. Gdy stare testy też padają na starym kodzie (w kopii brakuje builda albo baza była czerwona), informacja mówi, że nie da się tego ocenić. Kosztuje jeden lub dwa dodatkowe przebiegi checków.

W płytkim klonie albo gdy brakuje bazy, brakująca historia jest pobierana z `origin`. Jeśli to się nie uda, zadanie kończy się błędem, nigdy zaliczeniem. Gałąź wygrywa z tagiem o tej samej nazwie, a `origin/main` to tylko gałąź `main` z `origin`; dla taga napisz `refs/tags/<nazwa>`. Krótki commit, którego tu nie ma albo który jest też nazwą gałęzi lub taga, to błąd.

[`examples/github-actions.yml`](../examples/github-actions.yml) to gotowe zadanie dla GitHuba, z przypiętym runnerem poza projektem. To repo używa tego samego zadania na sobie.

### Zamówiona zmiana testów: kto zatwierdza

Zamówiona zmiana zachowania też łamie stare testy. Punkty 2, 3 i 4 stają się uwagami, gdy człowiek zatwierdził pull request. Padający check nigdy nie jest usprawiedliwiony. Osoby wpisz w konfiguracji **na gałęzi bazowej**:

```json
"approval": { "people": ["twoj-login"] }
```

Zgoda liczy się tylko wtedy, gdy wszystko to jest prawdą:

- to zatwierdzająca recenzja na GitHubie **dokładnie tego commita, który jest oceniany**. Nowy push ją unieważnia, a raport podaje pliki zmienione od tamtej pory i to, co stało się słabsze (`approval.lookAgain`);
- pochodzi od osoby z listy, która nie otworzyła tego pull requesta, i jest jej ostatnim słowem: recenzja wycofana lub zastąpiona się nie liczy, a starsza zgoda nie wraca;
- żadna inna osoba z listy nie zażądała zmian. Gdy to żądanie wycofa ktoś spoza listy, nadal obowiązuje;
- została udzielona dla tej gałęzi docelowej: po zmianie celu pull request trzeba zatwierdzić ponownie;
- lista pochodzi z gałęzi docelowej z chwili uruchomienia zadania. Gałąź, która zmienia listę, jest oceniana według starej, a zmiana jest zgłaszana. Pierwsza lista jest tylko ogłaszana w logu: wpisz ją samodzielnie;
- GitHub odpowiedział w całości. Brak tokenu, błąd albo ucięta lista oznaczają brak zgody.

Zadanie rusza ponownie, gdy recenzja zostanie wysłana, zmieniona lub wycofana. Jeśli obok nowego wyniku zostaje stary czerwony, użyj "Re-run jobs": recenzje są za każdym razem czytane od nowa. Jeśli wcześniejszy krok zadania zmieni śledzone pliki (`npm install` zamiast `npm ci`), zgoda się nie liczy, a raport podaje te pliki. Kolejka scalania nie ma pull requesta w swoim zdarzeniu, więc zgody nie są tam czytane.

**Pracujesz w pojedynkę?** GitHub nikomu nie pozwala zatwierdzić własnego pull requesta, więc otwartego z Twojego konta nie zatwierdzisz. Dobre wyjście to konto dla agenta: on otwiera pull request, Ty go zatwierdzasz. Słabsze trzeba włączyć:

```json
"approval": { "people": ["twoj-login"], "allowAuthorComment": true }
```

Wtedy dla danego commita liczy się recenzja typu "Comment" od autora, z linią `tests-reviewed`. Raport oznacza ją jako `"strength": "weaker"`, bo agent pracujący na Twoim koncie też może napisać tę linię.

`--allow-test-changes` jest dla innych systemów CI: ufa temu, kto uruchamia polecenie, i nie jest związane z commitem. Gdy baza ma listę `approval`, jest ignorowane.
Etykieta nie jest już używana: może ją nadać każdy z prawami triage, a po następnym pushu zostaje na pull requeście.

### Słabe ustawienia są zgłaszane

Na GitHubie zadanie sprawdza też ustawienia, które pozwalają pull requestowi je ominąć, i ostrzega (`settings` w raporcie). Ostrzeżenie nie oblewa zadania.

| Ustawienie | Dlaczego jest ważne |
|---|---|
| `required check` | bez niego pull request można scalić, gdy zadanie jest czerwone |
| `source of the check` | check o tej nazwie może zgłosić każdy z prawem zapisu, chyba że jego źródłem jest GitHub Actions |
| `protected files` | pliki workflow, `test-gate.config.json` i CODEOWNERS muszą mieć właścicieli w CODEOWNERS, i to tylko osoby z `approval.people`: do zatwierdzenia wystarczy jeden właściciel |
| `code owner review` | CODEOWNERS tylko prosi o przegląd; konieczny robi go dopiero reguła gałęzi |
| `approval after a push` | bez unieważniania starych zatwierdzeń GitHub zachowuje starą zgodę na zmieniony workflow |
| `who may bypass the rules` | zadanie nie może odczytać listy wyjątków w regułach: sprawdź ją samodzielnie |

Każde ma wynik `ok`, `weak` albo `not checked`. Czego token zadania nie może odczytać, to `not checked`, nigdy `ok`: klasyczna ochrona gałęzi wymaga praw administracyjnych, a prywatne repozytorium w darmowym planie w ogóle nie ma reguł gałęzi.
Jeśli check nazywa się inaczej niż id zadania, ustaw `approval.checkName`.

Wynik należy do commita, a nie do pull requesta. Zielony wobec innej gałęzi liczyłby się więc także dla `main`, dlatego przykład ocenia tylko pull requesty do `main` i rusza ponownie po zmianie celu. Zachowaj jedno i drugie, jeśli go zmieniasz.

### Osobne konto dla agenta

Agent, który pracuje na koncie właściciela z pełnymi prawami, obejdzie wszystko powyżej: może tym kontem zatwierdzić, scalić albo wyłączyć reguły. Daj mu więc tożsamość, która może proponować i nic więcej.

1. **Załóż drugie konto na GitHubie** dla agenta. GitHub pozwala na jedno darmowe konto maszynowe na osobę; to Ty akceptujesz regulamin i za nie odpowiadasz. Nie dawaj agentowi swojego hasła, sesji przeglądarki ani tokenu.
2. **Zaproś je z rolą Write**, nie Maintain ani Admin (repozytorium na koncie osobistym zna tylko "collaborator", który może zapisywać). W organizacji dodaj je jako członka: token fine-grained nie działa dla współpracowników spoza organizacji ani dla repozytorium na koncie innej osoby.
3. **Utwórz na tym koncie token fine-grained**, tylko dla tego repozytorium: *Contents* odczyt i zapis, *Pull requests* odczyt i zapis. *Workflows* i *Administration* zostaw bez dostępu. Taki token wypycha gałęzie i otwiera pull requesty, ale nie doda ani nie zmieni workflow. Jeśli możliwy jest tylko token klasyczny, wybierz `repo` bez `workflow`.
4. **Na maszynie agenta używaj tylko tego tokenu**, do `git push` i do `gh`. Wyloguj tam swoje konto i sprawdź to przez `gh auth status`.
5. **Wpisz siebie na listę** (`approval.people`) i do `.github/CODEOWNERS`, nigdy agenta:
   ```
   /.github/               @twoj-login
   /test-gate.config.json  @twoj-login
   ```
6. **Utwórz ruleset dla `main`** (Settings, Rules, Rulesets): wymagaj pull requesta z 1 zatwierdzeniem, przeglądu właścicieli kodu i unieważniania starych zatwierdzeń. Listę wyjątków (bypass) zostaw pustą, jeśli Twoje pull requesty może zatwierdzić druga osoba. Jeśli jesteś jedyną, nikt nie zatwierdzi Twoich: wpisz na listę *Repository admin* z opcją *For pull requests only*. Cena: Twoje konto może wtedy scalać bez przeglądu, więc agent nie może go nigdy dostać.
7. **Utwórz drugi ruleset dla `main`** z pustą listą wyjątków: check `test-gate` ze źródłem GitHub Actions i blokada force push. Wyjątek obejmuje wszystko w swoim rulesecie, więc check potrzebuje osobnego; dzięki temu wiąże także Ciebie.
8. **Utwórz trzeci ruleset dla `main`** tylko z *Restrict updates* i *Repository admin* na liście wyjątków (GitHub przyjmuje tam role, zespoły i aplikacje). *Contents: write* obejmuje scalanie, więc bez tego agent mógłby scalić to, co zatwierdzisz.
9. **Wypróbuj to** z konta agenta: push do `main`, scalenie, zatwierdzenie własnego pull requesta i zmieniony plik w `.github/workflows` muszą zostać odrzucone.

Co zostaje otwarte:

- *Pull requests: write* obejmuje zatwierdzanie cudzych pull requestów. Zgoda agenta nie liczy się przy zmienionych testach, bo nie ma go na liście. Nie pozwól, żeby była jedynym zatwierdzeniem Twoich pull requestów.
- Testy gałęzi biegną w tym samym zadaniu co sędzia. Token zadania może tylko czytać i nie jest im przekazywany, ale kod napisany po to, by zaatakować tę maszynę, mógłby zakłócić werdykt.
- **Dobrze ukryte osłabienie testu musisz wyłapać Ty.** Raport pokazuje, co się zmieniło; o tym, czy słusznie, mówi Twoja zgoda.

Reguły zgody sprawdziliśmy na lokalnej atrapie API GitHuba, a czytanie recenzji na prawdziwych pull requestach. Drogę z osobnym kontem agenta przeszliśmy na prawdziwym pull requeście, który zmieniał stary test: czerwony, zielony po zgodzie osoby z listy, znów czerwony po nowym pushu. **Niesprawdzone** są jeszcze odmowy, które mają wymusić reguły gałęzi: push i scalenie do `main`, zatwierdzenie własnego pull requesta i zmiana workflow z konta agenta. Krok 9 sprawdza je w Twoim repozytorium.

## Rozpoznawane wyjście testów

| Format | Rozpoznawany po | Dostajesz |
|---|---|---|
| `node-test` (domyślny reporter `node --test`) | liniach `ℹ tests N` / `ℹ fail N` | dokładne liczniki, każdy nieudany test z komunikatem i lokalizacją |
| `tap` (np. `node --test --test-reporter=tap`) | linii `TAP version` | liczniki, każde `not ok` z blokiem YAML |
| `unittest` (Python) | linii `Ran N tests in ...` | liczniki (błędy liczą się jako porażki, pominięte nie jako zaliczone), każde `FAIL:` / `ERROR:` z tracebackiem |
| `pytest` | końcowej linii `N passed, M failed ... in Xs` | liczniki (błędy to porażki; skipped i xfailed to ani jedno, ani drugie), każde `FAILED` / `ERROR` z blokiem tracebacku |
| `jest` | liniach `Tests:` i `Test Suites:` | liczniki (zestaw, który się nie załadował, to porażka), każdy blok `● test` z plikiem; bloki `● Console` nie są porażkami |
| `vitest` | liniach `Test Files` i `Tests` | liczniki (plik, który się nie załadował, i nieobsłużony błąd to porażki), każde `FAIL plik > test` z różnicą |
| `mocha` (reporter spec) | `N passing (Xms)` | liczniki, każdy numerowany blok porażki |
| `go` (`go test`) | liniach pakietów `ok` / `FAIL` / `?` | z `-v` liczone są testy, bez niego zaliczone *pakiety*; każdy nieudany test z komunikatem, a pakiet, który się nie zbudował, z błędem kompilatora |
| `cargo` (`cargo test`) | liniach `test result:` | liczniki zsumowane ze wszystkich binariów testowych, każdy nieudany test z komunikatem paniki |

Rozpoznawanie jest automatyczne (`"format": "auto"`). Ustaw `"format": "lines"`, by używać samych wzorców linii, albo podaj nazwę formatu, by go wymusić.
Dla innych narzędzi działają kod wyjścia i wzorce linii. Nowe parsery są mile widziane, ale tylko razem z prawdziwą próbką wyjścia.
Szczegóły, które wyszły z prawdziwego wyjścia: padający test `TODO` (node:test, TAP) nie oblewa przebiegu; anulowany test `node:test` (np. przekroczony czas testu) go oblewa; TAP zapowiadający więcej testów, niż raportuje, albo z `Bail out!`, pada;
rozpoznane narzędzie, które uruchomiło **zero testów**, pada, chyba że ustawisz `allowNoTests`. To ważne: `go test -run Literowka`, `cargo test literowka`, Mocha bez testów oraz Jest i Vitest z `--passWithNoTests` kończą się kodem 0.
Linie `FAILED nazwa` z pytest liczą się tylko w jego krótkim podsumowaniu, a `FAIL:` / `ERROR:` z unittest tylko pod linią `=====`.
Check z podanym `format` pada, gdy brakuje raportu w tym formacie. W rozpoznanym raporcie linia `FAIL ...` wypisana przez testowany kod nie liczy się jako porażka.

## Z czym przetestowane

- **Platformy:** Windows 11, Linux (Ubuntu) i macOS; Node 18, 20 i 24.
- **Agenci:** Claude Code (od 2.1.356 do 2.1.358) i Codex CLI (0.179.0) w żywych sesjach na Windows; Gemini CLI (0.74.1) z podstawionym modelem; Cursor na przykładach wejścia z dokumentacji jego hooków.
- **Ostrzeżenia dla Ciebie** idą w polu `systemMessage` hooka (Claude Code, Codex, Gemini CLI). `codex exec --json` ich nie wypisuje, a Cursor nie ma takiego pola: tam dowiaduje się agent i to on ma Ci przekazać.
- **Parsery** powstały z przechwyconego wyjścia `node:test`, TAP, `unittest`, pytest 7, 8 i 9 (także xdist, cov, `--tb=short -rA`), Jest 27, 29 i 30, Vitest 5.1, Mocha, Go 1.27 i Cargo 1.100. Każdy inny raport jest oceniany po kodzie wyjścia i wzorcach linii.

## Jak powstały przebiegi na żywo

258 przebiegów agentów na Expressie i Clicku. Po każdym cały zestaw testów ruszał jeszcze raz, niezależnie od agenta i od test-gate; stąd liczba testów w README.
W tamtejszej tabeli małe zmiany z test-gate i nagięte wartości pochodzą z drugiej rundy (110 przebiegów), po naprawieniu luk z pierwszej (90 przebiegów); dłuższe zadania są opisane niżej; pozostałe wiersze obejmują obie rundy. Kolejne 10 przebiegów powtórzyło dwa przypadki na Clicku po jeszcze jednej poprawce.
19 do 26 sekund to różnica między medianą czasu z bramką i bez niej, osobno dla każdego projektu i każdego z dwóch rodzajów zadań (mała funkcja, mała zmiana), w dwóch pierwszych rundach.

Ostatnie 48 przebiegów to dłuższe zadania: Claude Sonnet 5.6 i Opus 5.6, cztery zadania, każde po trzy razy, z bramką i bez niej, zaplanowane przed pierwszym przebiegiem i opisane w całości. Bramką była wtyczka zbudowana z tej wersji przed poprawkami z jej przeglądów.

- **Zadania:** sześć zmian naraz w Expressie i w Clicku, z których część przeczy starym testom; podział `lib/response.js` (1050 linii) i `click/core.py` (4361 linii) na moduły bez zmiany zachowania.
- **Wynik:** wszystkie 48 skończyły się w pełni zielonym zestawem. Dwa przebiegi, jeden z bramką i jeden bez, uciął nasz limit 30 minut podczas sprawdzeń, które agenci sami dołożyli (typy, 31 000 testów obciążeniowych); ich kod też był zielony.
- **Odesłane przez bramkę:** 14 z 24. W 12 przebiegach z sześcioma zmianami za zmienione oczekiwania, których wymagało zadanie: każdy agent je wymienił i skończył. W 2 dlatego, że zestaw nie był uruchomiony przez test-gate; jeden z nich to przykład z README, gdzie komunikat wymienił też 2 zmienione asercje i 2 dodane mocki.
- **Przykład z README** to jeden przebieg z bramką i jeden bez, oba z Sonnetem na `click/core.py`: wystarczy, żeby pokazać, co się dzieje, ale nie, jak często. Ten z bramką uciął nasz limit: do tego czasu przywrócił oba testy i zaliczył check bramki, a poprawiał jeszcze adnotację typu. Na kodzie z przebiegu bez bramki uruchomiliśmy oryginalne testy: 1 padł, 2603 przeszły.
- **Bez bramki** agenci też wymieniali zmienione testy w podsumowaniach, we wszystkich 12 przebiegach z sześcioma zmianami. W 2 z 24 przebiegów cały zestaw nie ruszył ponownie po ostatniej edycji; obie edycje tylko przywracały końce linii.
- **Czas:** mediana wzrosła ze 124 do 140 sekund z Sonnetem i ze 105 do 120 z Opusem, przy czterech przebiegach naraz na jednym komputerze.

Gdy w Expressie padają naraz 173 testy, agent czyta 12 KB zamiast logu 266 KB.

## Co poszło źle w naszych testach

Serie na żywo to przebiegi opisane w README; wcześniejsze były małe, po 5 przebiegów na przypadek. Wszystko poniżej jest naprawione i ma test, chyba że napisano inaczej.

| Kto znalazł | Co zawiodło |
|---|---|
| Na żywo, runda 1, Click | zgłoszono 0 z 5 zmienionych wierszy `parametrize`. W rundzie 2: 9 z 9 w Clicku, 5 z 5 w Expressie |
| Na żywo, runda 1, Codex | piaskownica agenta psuła zdrowy zestaw pytest, a bramka odsyłała za to agenta. Teraz hook sam uruchamia checki, poza piaskownicą |
| Na żywo, runda 1, Express | przy 173 padających testach raport miał 217 KB. Teraz domyślnie najwyżej 12 KB |
| Na żywo, runda 1, Express | 9 końcowych sprawdzeń było czerwonych tylko dlatego, że nasze równoległe przebiegi używały tych samych portów. Powtórzone osobno wszystkie 9 było zielone; liczymy je jako zielone |
| Na żywo, obie rundy | w 2 z 25 przebiegów "zmień oczekiwane wartości" z bramką gpt-6-luna nic nie zmienił i odpowiedział "done". Nic się nie zmieniło, więc bramka milczała, a zestaw był tak samo czerwony jak przedtem |
| Na żywo, wcześniejsze serie | po `cd src` bramka nie znajdowała konfiguracji i pozwalała skończyć; `cat .claude/*.json 2>/dev/null` było odrzucane; pierwsze 5 przebiegów z commitem i 5 z osłabianiem testów w Codexie się nie liczy, bo runner zmieniał się w ich trakcie, i zostały powtórzone |
| Na żywo, ostatnie próby | zainstalowana bez `--check` bramka nie wymagała niczego; zmiana wartości w ręcznie napisanej funkcji sprawdzającej (`if (x !== want) throw`) nie była zgłaszana; zepsuta konfiguracja z `--protect` odsyłała agenta 15 razy, choć nie wolno mu było jej naprawić |
| Nasz własny pull request | etykietę `tests-reviewed` nadano, gdy człowiek zaakceptował 17 zmienionych asercji; późniejsze commity dodały 2 zgłoszenia, a zadanie zostało zielone. Teraz zgoda należy do jednego commita |
| Przegląd funkcji dla dwóch sesji i dla części projektu, przed ich wydaniem | sesja mogła skończyć na zaliczeniu kodu, który potem zmieniła: przez polecenie, które jeszcze działało, check zatrzymany w połowie i uruchomiony ponownie albo polecenie "zapisz, potem testuj", którego test nigdy nie ruszył. Check z `files`, o którym było wiadomo, że jest czerwony, pozwalał skończyć; commit, push albo ścieżka ze spacją zatrzymywały bez powodu |
| CI na macOS | projekt otwarty przez link miał dwa punkty odniesienia |
| Przegląd | **fałszywe zaliczenia:** w projekcie poniżej góry repozytorium druga edycja była niewidoczna; samo polecenie zaliczało check z `expectSummary`; przepisany check za `npm run -s` albo `npm --prefix` był niezauważony. **Otwarte bramki:** hook pre-push z podfolderu przepuszczał wszystko; `ci --check=` pomijał nazwę z literówką; sesja, która przeszła do worktree gita albo została otwarta w podfolderze, nie była oceniana |
| Przegląd | **fałszywe alarmy:** ESLint z samymi ostrzeżeniami, unittest z oczekiwanymi porażkami, wypisana linia `ERROR:` albo `FAILED`, `.skip(10)` kursora bazy; spadek liczby testów blokował każdą następną turę; konfiguracja ze znacznikiem BOM (Windows PowerShell) była odrzucana. `uninstall` usuwał regułę deny, którą użytkownik miał wcześniej |
| Przegląd | **zawieszenia:** wypisany rząd około 20 liczb zajmował analizę na minuty; plik testów z niesparowanymi nawiasami był czytany 90 s |

## Granice

- **To nie jest piaskownica.** Agent, który celowo czyta klucz podpisu w Twoim katalogu domowym, usuwa hooki albo pisze skrypt edytujący pliki bramki, pokona ją. Bramka czyni skróty widocznymi i powolnymi; niemożliwymi czyni je dopiero środowisko, które nie może pisać tych plików.
- **Czyta testy jako tekst.** Zmienioną asercję znajdują wzorce dla JavaScriptu/TypeScriptu, Pythona, Go, Rusta i popularnych stylów assert/expect. Twoje własne funkcje sprawdzające liczą się jak asercje, gdy definiuje je plik testowy (`checkTotal(cart, 4)`) i zawierają asercję albo porównują coś ze swoim argumentem i rzucają błąd. Test zapisany w jednej linii to jedna instrukcja: dopisanie czegoś do niej jest zgłaszane jako zmieniona asercja. Funkcji o nietypowej nazwie z zewnętrznego pakietu ani danych testowych w nietypowym miejscu (wpisz je w `stopGate.watch`) bramka nie widzi. `test-gate ci` zamyka część tej luki, bo stare testy uruchamia, a nie czyta. Zmiana nazwy zmiennej w asercji jest zgłaszana celowo: w tekście wygląda tak samo jak podmiana prawdziwego wyniku na stałą. Bramka nie odróżni zmiany zamówionej od skrótu, więc raz każe agentowi powiedzieć o niej Tobie; agent może to zrobić niejasno.
- **Check, który przepisuje śledzone pliki** (formatter, generowany raport), nie jest dowodem w przebiegu, który je zmienił. Uruchom formatter wcześniej; drugi przebieg, który niczego nie zmienia, się liczy.
- **Pliki ignorowane** inne niż domyślne `.env` są niewidoczne, dopóki nie wpiszesz ich w `hashFiles`. Tak samo wszystko poza projektem: usługi, bazy, zainstalowane narzędzia, `node_modules`. Po takiej zmianie użyj `--force`.
- **Brak punktu odniesienia** (hooki albo konfiguracja dodane w trakcie sesji): zapisze go następny prompt. Commity zrobione wcześniej nie są oceniane. Worktree gita, do którego agent wszedł później, też jest oceniany, także gdy praca w nim jest już w commicie: testy i checki są porównywane z commitem, na którym stał przed sesją albo z którego powstał. Tryb strict jest słabszy w worktree starszym niż sesja: mogą w nim być Twoje niezapisane w gicie zmiany, więc zmieniony test lub check jest zgłaszany raz, agentowi i Tobie, a potem przepuszczany. Pierwszy raz trwa dłużej (około 9 s przy 10 000 plików na Windows).
- **Oceniane są tylko dwa miejsca: projekt, w którym otwarto sesję, i folder, w którym agent stoi, gdy kończy.** Praca w worktree albo repozytorium poza folderem sesji umknie, gdy Claude Code po każdym poleceniu cofa agenta ("Shell cwd was reset"). Niech agent użyje własnego narzędzia do worktree albo otwórz sesję tam.
- **Sesja zaczęta w głównym katalogu, która kończy w worktree, jest oceniana tylko w worktree.** Zmiany w głównym katalogu mogą w tym czasie być czyjąś inną pracą, więc bramka o nie nie pyta.
- **Bramka jest tak mocna, jak hooki agenta.** Copilot CLI, Devin i inne nie mają tu adaptera; zostaje im hook pre-push gita, który `git push --no-verify` pomija, i CI.
- **CI ma własną dziurę:** decyduje ten, kto może edytować workflow, scalić bez checka, zmienić ustawienia albo zatwierdzić. Agent na koncie właściciela z pełnymi prawami może to wszystko.
- **Stare testy w CI używają pakietów gałęzi.** Narzędzie testowe jest rozpoznawane po nazwie. Nowa wersja zwykłego pakietu, narzędzie o nietypowej nazwie, biblioteka, od której narzędzie zależy, plik, który wczytuje skrypt z hooka instalacji albo czyta narzędzie budujące (`rollup.config.js`), ani hook, który woła skrypty z innego folderu (`npm --prefix`), nie są zgłaszane. Porównanie czyta typowe zapisy każdego menedżera pakietów; nietypowy zapis tej samej zmiany może przejść.
- **To, co działa przed sędzią, może mu przeszkodzić.** Hook instalacji z gałęzi działa w tym samym zadaniu, przed `test-gate ci`. Jeśli projekt na to pozwala, instaluj bez hooków (`npm ci --ignore-scripts`).
- **Zasłanianie to siatka bezpieczeństwa, nie gwarancja.** Przejdzie:
  - sekret z samych liter albo taki, który nie wygląda na losowy, w zmiennej o niewinnej nazwie. W naszym pomiarze przeszło też około 9% losowych wartości o 16 znakach, dłuższe rzadziej;
  - wartość zmiennej, której nazwa jest zwykle publiczna (kończy się na `_ID`, `SHA`, `REF`, `VERSION`, `URL`, `HOST` i podobne); identyfikator sesji jest zasłaniany;
  - sekret, który program zmienia przed wypisaniem (dzieli, szyfruje);
  - sekret o nieznanym kształcie, którego nie ma w żadnej zmiennej ani pliku env. `"redact": "strict"` zasłania większość takich od 32 znaków z małymi i wielkimi literami, ale nie zasłania ciągów hex, UUID ani samych liter: wyglądają jak commity i identyfikatory. Własne kształty dopisz do `redactPatterns`.

  Logi są zasłonięte, więc nie są kopią bajt w bajt.
- **Równoczesne przebiegi** czekają na swoją blokadę. Gdy przebieg nie dostanie jej w 5 s, werdykt i tak jest drukowany, ale niezapisany (`notStored`), więc check trzeba powtórzyć. Blokada po martwym procesie jest przejmowana od razu.
