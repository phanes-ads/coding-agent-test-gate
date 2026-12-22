# agent-verify-runner

> **Tworząc Phanesa, nie robimy tylko rzeczy komercyjnych - dzielimy się też tym, czego się uczymy.** Dziś publikujemy `agent-verify-runner`, bo wierzymy, że może pomóc każdemu, kto pozwala agentom AI pisać i weryfikować kod. Jak będziesz mieć chwilę, zajrzyj na [getphanes.com](https://getphanes.com). A jeśli to repo Ci się przyda, zostaw proszę gwiazdkę.

**Deterministyczny runner weryfikacji dla agentów AI piszących kod.** Uruchom przez niego dowolny test, lint, build lub smoke i dostań
JEDNĄ linię JSON z werdyktem. Pełny log zostaje na dysku, ten sam kod nie jest weryfikowany dwa razy, a przebieg, który nie udowodnił się sam, nigdy nie liczy się jako zaliczony.

Polski | [English](README.md)

Działa z każdym językiem i każdym narzędziem do testów (potrzebuje tylko polecenia, które kończy się kodem wyjścia). Zero zależności, Node 18 lub nowszy.
W repo jest Agent Skill (`SKILL.md`), żeby Claude Code, Cursor, Codex i inne agenty używały go poprawnie.

## Po co

Agenci AI weryfikują własną pracę cały dzień. Trzy rzeczy psują się wciąż od nowa:

- **Logi zalewają kontekst.** Test drukuje tysiące linii, a agent trzyma je wszystkie w kontekście przez każdą następną turę.
- **Fałszywe zaliczenia.** Skrypt, który wyłożył się w połowie, przekroczył czas albo nie wydrukował podsumowania, w niektórych układach i tak kończy się kodem 0, a agent melduje "testy przechodzą".
- **Ten sam zestaw biegnie w kółko** na kodzie, który się nie zmienił, a agent nie odróżnia świeżego wyniku od starego.

`agent-verify` naprawia wszystkie trzy małą, nudną, deterministyczną nakładką.

## Co dostajesz

- **Jedna linia JSON na przebieg:** werdykt, powód, liczniki, każda nieudana linia z kontekstem, ścieżka pełnego logu.
- **Nigdy fałszywego zaliczenia.** Przebieg przechodzi tylko wtedy, gdy nic mu nie przeczy: brak przekroczenia czasu, brak sygnału zabicia, kod wyjścia 0, obecna wymagana linia podsumowania (gdy ją wymagasz) i zero nieudanych linii.
- **Cache wg dokładnego stanu drzewa.** Odcisk obejmuje HEAD, każdą zmianę (dodaną do indeksu i nie), pliki nieśledzone i pliki lock. Ten sam odcisk = ten sam kod = zapisany werdykt (`cached: true`). Każda edycja zmienia odcisk.
- **Bramka przed pushem i wydaniem:** `agent-verify --status <check>` kończy się kodem 0 tylko wtedy, gdy zapisane zaliczenie jest ważne dla bieżącego drzewa.
- **Dowody porażki nigdy nie są ucinane.** Każda nieudana linia niesie kolejne linie. Awaria bez nieudanych linii niesie linie błędów i ogon wyjścia.
- **Przekroczenie czasu zabija całe drzewo procesów**, więc zawieszony proces potomny nie utrzyma runnera w oczekiwaniu.
- **Działa też poza gitem** (wtedy liczy odcisk z drzewa plików).

## Szybki start

```sh
git clone https://github.com/phanes-ads/agent-verify-runner.git
cd agent-verify-runner
npm link            # dodaje `agent-verify` do PATH (albo: node bin/agent-verify.mjs ...)
```

W swoim projekcie:

```sh
agent-verify "npm test"
```

```json
{"command":"npm test","name":"npm_test","treeHash":"9f2c...","ok":true,"reason":null,"exitCode":0,"counts":{"ok":12,"fail":0},"summary":null,"failures":[],"durationMs":1840,"logPath":".agent-logs/2026-12-22T10-00-00-000Z-npm_test.log","logBytes":2210,"finishedAt":"2026-12-22T10:00:01.900Z","completed":true,"cached":false}
```

Uruchom ponownie bez dotykania kodu, a dostaniesz ten sam werdykt od razu, z `"cached":true`.

Przebieg z porażką:

```json
{"ok":false,"reason":"exit code 1","exitCode":1,"counts":{"ok":1,"fail":1},"failures":[{"line":"FAIL parses empty input","context":["  expected 1","  received 2"]}],"cached":false}
```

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

## Uczciwe ograniczenia

- Werdykt porażki też trafia do cache. Po poprawce kodu drzewo się zmienia i check biegnie od nowa. Użyj `--force` przy niestabilnych testach albo zmianie poza drzewem (usługa, zmienna środowiskowa).
- Dwa przebiegi tego samego polecenia w tej samej chwili mogą nadpisać sobie wpis w `last.json`. Uruchamiaj checki jeden po drugim.
- Logi zawierają pełne wyjście polecenia. Nie uruchamiaj checków, które drukują sekrety.
- Domyślne wzorce pasują do linii, które ZACZYNAJĄ się od `OK`/`PASS` albo `FAIL`/`FAILED`. Dla innych formatów ustaw `okLine` / `failLine`; kod wyjścia działa tak czy inaczej.

## Rozwój

```sh
npm test      # 43 testy, node:test, bez zależności
```

## Licencja

MIT. Stworzone przez [Phanes](https://getphanes.com).
