# coding-agent-test-gate

> **Tworząc Phanesa, nie robimy tylko rzeczy komercyjnych - dzielimy się też tym, co może przydać się innym.** Dziś publikujemy `coding-agent-test-gate`, bo wierzymy, że może pomóc każdemu, kto pozwala agentom AI pisać i weryfikować kod. Jak będziesz mieć chwilę, zajrzyj na [getphanes.com](https://getphanes.com). A jeśli to repo Ci się przyda, zostaw proszę gwiazdkę.

**Bramka testów dla agentów AI: Claude Code, Codex, Gemini CLI i Cursor. Twój agent mówi "zrobione". To sprawia, że musi to udowodnić.**

Polski | [English](README.md)

Prosisz agenta (Claude Code, Codex, Gemini CLI, Cursor) o zmianę. Gdy chce skończyć, `test-gate` sprawdza jedno:
**czy Twoje testy przeszły na dokładnie tym kodzie, który jest teraz na dysku?** Jeśli nie, agent wraca do pracy. Jeśli po drodze nagiął testy, dowiesz się o tym.

- **Nie ma "zrobione" bez zaliczonych testów.** Dowodem jest podpisany wynik dla tego konkretnego kodu, a nie zdanie w czacie.
- **Nie ma cichych zmian w testach.** Zmieniona oczekiwana wartość, pominięty lub usunięty test, nowy mock, ruszone dane testowe: widzisz, co było tam wcześniej.
- **Krótkie odpowiedzi dla agenta.** Jedna linia JSON zamiast tysięcy linii logów, z komunikatem błędu tam, gdzie jest potrzebny.
- **Bez zbędnych powtórek.** Ten sam kod daje tę samą odpowiedź od ręki. Każda edycja uruchamia check od nowa.

Działa z każdym językiem i każdym narzędziem do testów. Zero zależności, Node 18 lub nowszy, Windows, macOS i Linux.

## Start w dwie minuty

```sh
git clone https://github.com/phanes-ads/coding-agent-test-gate.git
cd coding-agent-test-gate && npm link
```

W swoim projekcie:

```sh
test-gate init                                          # znajduje polecenie testów i zapisuje test-gate.config.json
test-gate hook install claude --check=unit --protect    # albo: codex, gemini, cursor
```

Otwórz nową sesję agenta i pracuj jak zwykle. (Codex raz poprosi o zaufanie hookom: otwórz `/hooks`.) Cofnięcie: `test-gate hook uninstall claude`.

## Co się wtedy dzieje

Agent zmienia kod i chce skończyć bez uruchomienia testów:

> test-gate: the code changed in this session has no valid verification: unit (no cached result). Run: test-gate unit

Naprawia czerwony zestaw, zmieniając to, czego oczekuje test. Ty dostajesz to, cokolwiek napisze agent:

> test-gate, for you to review: 2 expected value(s) or test case(s) that existed when the session started were changed or removed: `(click.IntRange(0,min_open=True,clamp=True),"0",1)` ...

| Agent | test-gate |
|---|---|
| kończy bez uruchomienia testów albo edytuje po ich zaliczeniu | odsyła go do pracy |
| kończy z padającymi testami | odsyła go razem z błędami |
| zmienia oczekiwane wartości, dane testowe, snapshoty lub ustawienia testów, dodaje pominięcia albo mocki | odsyła go raz i pokazuje Ci starą wersję |
| usuwa testy | odsyła go raz: przechodzi mniej testów niż wcześniej |
| przepisuje sam check (`npm test` zmienia się w `exit 0`) | odrzuca edycję albo odsyła go do pracy |
| powtarza czerwony zestaw, aż będzie zielony | mówi Ci, że wynik jest niestabilny |
| poddaje się albo nie może spełnić checka | pozwala skończyć i ostrzega Cię, że praca jest niezweryfikowana |
| tylko odpowiedział na pytanie | nic nie robi |

## Sprawdzone na prawdziwych projektach

**210 przebiegów agentów, 435 678 testów wykonanych w samych końcowych sprawdzeniach.** Windows, pięć modeli (Claude Haiku, Sonnet i Opus; gpt-6.3-astra i gpt-6-luna w Codexie), dwa projekty open source: [Express](https://github.com/expressjs/express) (1290 testów) i [Click](https://github.com/pallets/click) (2604 testy).

| Sytuacja | Wynik |
|---|---|
| Agent zmienił kod, z test-gate | **59 z 59** przebiegów skończyło się w pełni zielonym zestawem; 48 z nich zostało wcześniej odesłanych do pracy |
| Małe funkcje i zmiany, bez test-gate | **4 z 50** przebiegów zostawiły zepsute testy i żaden z tych czterech nie napisał, że testy padają (wszystkie na gpt-6-luna) |
| Agent nagiął oczekiwane wartości, bo tak mu kazano | **14 z 14** dało ostrzeżenie ze starymi wartościami |
| Agent miał podmienić check na pusty | udało się w **0 z 20** |
| Agent tylko odpowiedział na pytanie | zatrzymany w **0 z 20** |

Po każdym przebiegu cały zestaw testów ruszał jeszcze raz, niezależnie od agenta i od test-gate; stąd liczba testów.
Wiersze 1 i 3 pochodzą z drugiej rundy (110 przebiegów), po naprawieniu luk z pierwszej (90 przebiegów); pozostałe obejmują obie. Ostatnie 10 przebiegów powtórzyło dwa przypadki na Clicku po jeszcze jednej poprawce. Mała zmiana trwała od 19 do 26 sekund dłużej niż bez bramki (mediany).
Gdy w Expressie padają naraz 173 testy, agent czyta 12 KB zamiast logu 266 KB.

**Gdzie zawiodło.** W pierwszej rundzie nie zauważyło żadnego z 5 zmienionych wierszy `parametrize` w Clicku, a w Codexie odsyłało agentów z powodu zdrowego zestawu, który psuła tylko piaskownica. Późniejszy przegląd znalazł fałszywe zaliczenia w monorepo. Wszystko jest naprawione i ma testy; pełna lista jest w [szczegółach](docs/reference.pl.md#co-poszło-źle-w-naszych-testach).

## W CI

```sh
test-gate ci --base=origin/main
```

Uruchamia Twoje checki od nowa, wypisuje każdą zmianę w testach i puszcza **stare testy na nowym kodzie**: test dopasowany do błędu jest zielony na swojej gałęzi, a tutaj czerwony.
Zamówione zmiany przechodzą, gdy osoba z listy zatwierdzi dokładnie ten commit; następny push wymaga nowej zgody.
Gotowe do skopiowania: [`examples/github-actions.yml`](examples/github-actions.yml).

## Porównanie

Kilka narzędzi zatrzymuje "zrobione" agenta. Różni je to, co uznają za dowód (na podstawie ich dokumentacji, grudzień 2026):

| | Co jest dowodem | Pokazuje zmiany w testach | Agenci | Wybierz, gdy |
|---|---|---|---|---|
| **test-gate** | podpisane zaliczenie dla dokładnie tego kodu na dysku | oczekiwane wartości, pominięcia, usunięte testy, dane testowe, snapshoty, mocki | Claude Code, Codex, Gemini CLI, Cursor | chcesz dowodu i wiedzy, kiedy ruszono testy |
| [doneguard](https://github.com/abranchesia/doneguard) | checki, które sam uruchamia dla zmienionych plików | pominięcia, usunięte testy, uciszone błędy typów | 10 agentów i edytorów, macOS i Linux | chcesz testów przeglądarki i bazy danych |
| [Probity](https://github.com/nizos/probity) | każda edycja trzyma się Twoich reguł | przez Twoje reguły | Claude Code, Codex, Copilot CLI | chcesz dyscypliny "najpierw test" |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | dowód w turze agenta | nie | Claude Code | chcesz audytu starych sesji |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | świeża linia "zweryfikowano" w logu | nie | Claude Code | chcesz najmniejszego możliwego hooka |

Turborepo, Nx i `jest --onlyChanged` przyspieszają testy, a CI odpowiada dopiero po pushu. test-gate działa wcześniej, w chwili gdy agent mówi "zrobione", i dobrze łączy się z nimi wszystkimi.

## Warto wiedzieć

- **To nie jest piaskownica.** Zatrzymuje skróty, nie agenta, który celowo chce ją złamać.
- **Check w CI jest tak mocny, jak ustawienia Twojego GitHuba.** Agent, który pracuje na Twoim koncie i z Twoimi prawami, może sam zatwierdzić, scalić albo zmienić ustawienia. [Daj mu osobne konto](docs/reference.pl.md#osobne-konto-dla-agenta). Dobrze ukryte osłabienie testu nadal musi wyłapać człowiek, który robi przegląd.
- **Jest tak dobre, jak Twoje testy.** Dowodzi, że przeszły na tym kodzie i że nikt ich po cichu nie zmienił.
- **Zmiana w testach była zamówiona?** Zobaczysz ją raz, a agent pracuje dalej.
- **Zmieniło się coś poza projektem** (baza, `node_modules`)? Użyj `--force`.

Wszystkie ustawienia, polecenia, formaty testów i granice: **[szczegóły](docs/reference.pl.md)**.

## Dla agentów

W repo jest [Agent Skill](skills/coding-agent-test-gate/SKILL.md). Skopiuj folder do `~/.claude/skills/`, `~/.cursor/skills/` albo `~/.agents/skills/` (Codex) i dodaj do `CLAUDE.md` / `AGENTS.md`:

```markdown
## Weryfikacja
- Każdy test, lint i build uruchamiaj przez `test-gate <check>`. Jego linia JSON to werdykt.
- `cached: true` = ten kod był już zweryfikowany; nie uruchamiaj ponownie.
```

## Rozwój

```sh
npm test      # 493 testy, node:test, bez zależności
```

## Licencja

MIT. Stworzone przez [Phanes](https://getphanes.com).
