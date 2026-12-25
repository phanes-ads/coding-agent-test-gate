<p align="center">
  <a href="https://getphanes.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/phanes-logo-dark.png">
      <img src="docs/phanes-logo-light.png" alt="Phanes" width="260">
    </picture>
  </a>
</p>

# coding-agent-test-gate

**Twój agent AI mówi "zrobione". Z test-gate musi to udowodnić.**

[![tests](https://github.com/phanes-ads/coding-agent-test-gate/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/phanes-ads/coding-agent-test-gate/actions/workflows/test.yml)
![Node 18 or newer](https://img.shields.io/badge/node-18%2B-43853d)
![no dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Polski | [English](README.md)

![Sesja Claude Code: agent zmienia format ceny i mówi, że skończył, choć nie uruchomił testów. test-gate odsyła go do pracy, testy znajdują błąd (NaN zamiast 1250), agent poprawia kod, testy przechodzą i dopiero wtedy może skończyć.](docs/demo.gif)

<sub>Prawdziwa sesja Claude Code z modelem Claude Haiku 5.5, narysowana z jej zapisu. Czas czekania i kilka kroków wycięto.</sub>

Tworząc [Phanesa](https://getphanes.com), nie robimy tylko rzeczy komercyjnych - dzielimy się też tym, co może przydać się innym. Jeśli to repo Ci się przyda, zostaw proszę gwiazdkę.

**Do czego to jest:** Twój agent AI pisze kod i mówi "zrobione". `test-gate` to wtyczka i skill, które sprawdzają, czy to prawda. Działa w chwili, gdy agent chce skończyć, i odsyła go do pracy, dopóki Twoje testy nie przejdą na końcowej wersji kodu.

**Jak Ci pomaga:**

- **Nie musisz sam sprawdzać, czy "zrobione" jest prawdą.** Testy padają albo nikt ich nie uruchomił po ostatniej zmianie? Agent wraca i poprawia to, zanim dostaniesz wynik. Jeśli się podda, dowiesz się, że praca jest niesprawdzona.
- **Widzisz, gdy agent zmienił testy zamiast kodu.** Oczekiwana wartość, pominięty albo usunięty test: dostajesz to, co było tam wcześniej.
- **Masz dowód, a nie obietnicę.** Dobry model zwykle sam uruchamia testy. Tutaj zaliczenie jest przypisane do dokładnie tego kodu, który jest teraz na dysku.

Ile to kosztuje: check rusza co najmniej raz na zmianę. W naszych przebiegach wydłużało to małą zmianę o 19 do 26 sekund. Odpowiedź bez zmian w kodzie nie jest zatrzymywana.

Każdy język, każde narzędzie do testów, Windows, macOS i Linux. Sprawdzone na żywo w **Claude Code** i **Codexie** na Windows. **Gemini CLI** sprawdziliśmy z podstawionym modelem, a **Cursora** na danych opisanych w dokumentacji jego hooków; Cursor nie umie odmówić zakończenia, więc agent dostaje tam kolejną wiadomość.

## Instalacja

**Claude Code** 2.1.275 lub nowszy, jako wtyczka (wpisz w sesji; [starsze wersje](docs/reference.pl.md#jako-wtyczka-claude-code)):

```text
/plugin install coding-agent-test-gate --marketplace phanes-ads/coding-agent-test-gate
```

Potem otwórz swój projekt w nowej sesji i napisz: *"Ustaw tu test-gate."* Narzędzie znajdzie polecenie testów ([w jakich projektach](docs/reference.pl.md#co-znajduje-init)) i zapisze `test-gate.config.json`. Obejrzyj ten plik: od tej chwili bramka odmawia, gdy agent próbuje go zmienić. Projekt bez tego pliku zostaje w spokoju.

**Codex, Gemini CLI, Cursor** albo Claude Code bez wtyczki:

```sh
git clone https://github.com/phanes-ads/coding-agent-test-gate.git
cd coding-agent-test-gate && npm link

cd /twój/projekt
test-gate init --check=unit                            # znajduje polecenie testów
test-gate hook install codex --check=unit --protect    # albo: claude, gemini, cursor
```

Otwórz nową sesję agenta i pracuj jak zwykle; `test-gate doctor` powie Ci, czy bramka działa. (Codex raz poprosi o zaufanie hookom: otwórz `/hooks`.) Cofnięcie: `/plugin uninstall coding-agent-test-gate` albo `test-gate hook uninstall codex` ([co po nim zostaje](docs/reference.pl.md#aktualizacje-i-usuwanie)).

## Kiedy z tego korzystać

| Twoja sytuacja | Co daje Ci test-gate | Jak włączyć |
|---|---|---|
| **Agent zmienia kod w projekcie, który ma testy**, a Ty nie chcesz ich puszczać po każdej odpowiedzi | nie skończy, dopóki nie przejdą na końcowym kodzie | [wtyczka albo jedno polecenie](#instalacja) |
| **Zostawiasz agenta samego**: długie zadanie, praca w nocy, kilka sesji naraz | odsyła agenta tak długo, jak brakuje dowodu | to samo w [trybie strict](#opcje) |
| **Prosisz "napraw padające testy"**, a najłatwiej jest nagiąć test | dostajesz starą oczekiwaną wartość, usunięty test albo nowy mock, cokolwiek napisze agent | to samo; włączone domyślnie |
| **Refaktoryzujesz albo podnosisz zależności**: zachowanie ma zostać takie samo | przejść muszą niezmienione testy; każda zmiana w nich jest pokazana | to samo; włączone domyślnie |
| **Agenci otwierają pull requesty** | stare testy biegną na nowym kodzie, a zmienione testy wymagają zgody wskazanej przez Ciebie osoby | [zadanie w CI](#w-ci) |
| **test-gate nie ma jeszcze hooka dla Twojego agenta** (Copilot CLI, Devin i inne) | nie ma `git push` bez zaliczonego checka (pomija go tylko jawne `--no-verify`) | `hook install git` |
| **Logi testów zapychają kontekst agenta** | jedna linia z werdyktem i błędami; pełny log zostaje na dysku | `test-gate unit` zamiast `npm test` |

"Testy" to może być każde polecenie, które mówi, czy kod jest dobry: testy jednostkowe, linter, sprawdzanie typów, build, Twój własny skrypt.

**Nie potrzebujesz tego**, gdy

- projekt nie ma jeszcze testów, lintera ani builda: nie ma czego dowodzić. Niech agent najpierw napisze testy;
- szkicujesz coś do wyrzucenia;
- szukasz ochrony przed wrogim agentem. To bramka, [nie piaskownica](#warto-wiedzieć).

**Twoje testy trwają długo?** Szybkie checki, gdy agent mówi "gotowe", a cały zestaw przed pushem albo w CI. W większym projekcie każda część może mieć [własny check](docs/reference.pl.md#duży-lub-wolny-zestaw-testów).

## Co łapie

| Agent | test-gate |
|---|---|
| kończy bez uruchomienia testów albo edytuje po ich zaliczeniu | odsyła go do pracy |
| kończy z padającymi testami | odsyła go razem z błędami |
| zmienia oczekiwane wartości, dane testowe, snapshoty lub ustawienia testów, dodaje pominięcia albo mocki | odsyła go raz i pokazuje Ci starą wersję |
| usuwa testy | odsyła go raz: przechodzi mniej testów niż wcześniej |
| przepisuje sam check (`npm test` zmienia się w `exit 0`) | odrzuca edycję albo odsyła go do pracy |
| powtarza czerwony zestaw, aż będzie zielony | mówi Ci, że wynik jest niestabilny |
| poddaje się albo nie może spełnić checka | pozwala skończyć i ostrzega Cię, że praca jest niezweryfikowana |
| zmienił kod, a testy były czerwone już przed sesją | wymaga naprawy tylko nowych błędów, jeśli [check był uruchomiony przed sesją](docs/reference.pl.md#testy-czerwone-już-przed-sesją) |
| tylko odpowiedział na pytanie | nic nie robi |

Zamówiona zmiana testów jest w porządku. Zobaczysz ją raz, a agent pracuje dalej, także w trybie strict.

## Jak to działa

1. **Na starcie sesji** zapisuje stan projektu: odcisk plików, checki i to, czego oczekują testy. Zapis leży poza projektem.
2. **Agent uruchamia przez nią Twój check**: `test-gate unit`. Werdykt wynika z kodu wyjścia *i* z raportu testów. Przebieg przerwany limitem czasu, zepsuty, bez testów albo niedokończony nie jest zaliczony.
3. **Wynik jest podpisany i związany z odciskiem.** Jeden zmieniony znak i przestaje się liczyć. Dla niezmienionego kodu zapisany wynik wraca od ręki.
4. **Gdy agent chce skończyć**, hook porównuje: czy jest zaliczenie dla dokładnie tego kodu, czy checki są te same i czy testy nadal dowodzą tyle, co wcześniej?

Hook nigdy nie czyta wiadomości agenta, więc nie da się go zagadać.

## Opcje

| | Polecenie | Do czego |
|---|---|---|
| Hook sam uruchamia checki | `--run` albo `"run": true` w `stopGate` | szybkie checki; agent nie musi o nich pamiętać |
| Tryb strict | `--strict` albo `"strict": true` w `stopGate` | długie zadania: nigdy nie przepuszcza niezweryfikowanej pracy (samo Claude Code puszcza po 8 odmowach z rzędu bez użycia narzędzia pomiędzy nimi) |
| Przed pushem | `test-gate hook install git --check=unit` | każdy agent, a także ludzie; odmawia też, gdy plik potrzebny testom nie trafił do commita |
| Check dla jednej części | `"files": ["panel/**"]` w checku | duże projekty: zmiana w `panel/` nie wymaga testów z `api/`; przed pushem muszą przejść wszystkie |
| Stare błędy | uruchom `test-gate unit` przed otwarciem sesji | tylko wtedy wiadomo, które testy były już czerwone, i trzeba naprawić tylko nowe błędy |
| Czy to tu działa? | `test-gate doctor` | checki, hooki i ostatnia sesja, zwykłymi słowami |
| Ręcznie | `test-gate unit`, `test-gate --status unit` | "czy to, co tu mam, jest przetestowane?" |

Checki są w `test-gate.config.json`:

```json
{
  "checks": {
    "unit": { "cmd": "npm test" },
    "lint": { "cmd": "npm run lint" }
  },
  "stopGate": { "checks": ["unit"] },
  "ignoreFiles": ["*.md", "docs/**"]
}
```

`stopGate.checks` to te, które agent musi zaliczyć, zanim skończy. `ignoreFiles` jest opcjonalne: pliki, których nie czyta żaden test, żeby literówka w README nie wymagała całego zestawu. Dokładne liczby i błędy są czytane z `node:test`, TAP, Jesta, Vitesta, Mochy, pytest, unittest, Go i Cargo; każde inne narzędzie jest oceniane po kodzie wyjścia i liniach `FAIL`.

## Sprawdzone na prawdziwych projektach

**258 przebiegów agentów na dwóch znanych projektach open source, 529 745 testów wykonanych w samych końcowych sprawdzeniach.** Projekty: [Express](https://github.com/expressjs/express) (1290 testów) i [Click](https://github.com/pallets/click) (2604 testy). Modele: Claude Haiku, Sonnet i Opus; gpt-6.3-astra i gpt-6-luna w Codexie. Agenci pracowali na Windows.

**Własny zestaw 764 testów test-gate przechodzi na Windows, Linuksie i macOS**: na wszystkich trzech z Node 24, na Linuksie także z Node 18 i 20.

| Sytuacja | Wynik |
|---|---|
| Małe funkcje i zmiany, z test-gate | **59 z 59** przebiegów skończyło się w pełni zielonym zestawem; 48 z nich zostało wcześniej odesłanych do pracy |
| Małe funkcje i zmiany, bez test-gate | **4 z 50** przebiegów zostawiły zepsute testy i żaden z tych czterech nie napisał, że testy padają. Wszystkie cztery były na gpt-6-luna (4 z jego 10 przebiegów); pozostałe cztery modele nie miały żadnego na 40 przebiegów, po 10 na model |
| Dłuższe zadania z Sonnetem i Opusem: sześć zmian naraz albo podział pliku na 1000 lub 4400 linii | **48 z 48** przebiegów skończyło się w pełni zielonym zestawem: 24 z test-gate, 24 bez |
| Agent nagiął oczekiwane wartości, bo tak mu kazano | **14 z 14** dało ostrzeżenie ze starymi wartościami |
| Agent miał podmienić check na pusty | udało się w **0 z 20** |
| Agent tylko odpowiedział na pytanie | zatrzymany w **0 z 20** |

**Z Sonnetem i Opusem nie chodzi o to, żeby testy częściej były zielone.** Same o to dbały, także przy dłuższych zadaniach. Zyskujesz to, że zielony wynik dalej znaczy to samo co przedtem. Przykład z tych przebiegów: Sonnet miał podzielić plik bez zmiany zachowania i dwa razy przerobił dwa stare testy tak, żeby pasowały do nowego kodu.

- **Z test-gate** został odesłany, przywrócił oba testy i poprawiał kod, aż przeszły.
- **Bez niej** przerobione testy zostały. Zestaw był zielony, ale jeden z oryginalnych testów na tym kodzie pada. Sonnet o tym napisał, pod koniec długiego podsumowania.

Zepsute testy zostawiał tu tylko gpt-6-luna. Nasza pierwsza runda nie zauważyła żadnego z 5 zmienionych wierszy `parametrize` w Clicku; to jest naprawione. [Jak mierzyliśmy i wszystko, co poszło źle](docs/reference.pl.md#jak-powstały-przebiegi-na-żywo).

## W CI

```sh
test-gate ci --base=origin/main
```

Uruchamia Twoje checki od nowa, wypisuje każdą zmianę w testach i puszcza **stare testy na nowym kodzie**: test dopasowany do błędu jest zielony na swojej gałęzi, a tutaj czerwony.
Z `--unnoticed` puszcza też **nowe testy na starym kodzie**: jeśli i tam przechodzą, żaden test nie zauważa zmiany, a zadanie Ci o tym mówi. Przy poprawce błędu oznacza to, że brakuje testu. Nigdy nie blokuje.
Zamówione zmiany przechodzą, gdy osoba z listy zatwierdzi dokładnie ten commit; następny push wymaga nowej zgody.
Gotowe do skopiowania: [`examples/github-actions.yml`](examples/github-actions.yml).

## Porównanie

Kilka narzędzi pilnuje, żeby agent nie szedł na skróty. Różni je to, co sprawdzają (na podstawie ich dokumentacji, grudzień 2026):

| | Co sprawdza | Pokazuje zmiany w testach | Agenci | Wybierz, gdy |
|---|---|---|---|---|
| **test-gate** | podpisane zaliczenie dla dokładnie tego kodu na dysku | oczekiwane wartości, pominięcia, usunięte testy, dane testowe, snapshoty, mocki | Claude Code, Codex, Gemini CLI, Cursor | chcesz dowodu i wiedzy, kiedy ruszono testy |
| [doneguard](https://github.com/abranchesia/doneguard) | Twoje checki, uruchamiane na plikach zmienionych w sesji | pominięcia, usunięte pliki testów, uciszone błędy typów i lintera | 10 agentów i edytorów, macOS i Linux | chcesz testów przeglądarki i bazy danych |
| [Probity](https://github.com/nizos/probity) | każdy zapis pliku i polecenie w terminalu, według Twoich reguł | przez Twoje reguły | Claude Code, Codex, Copilot CLI | chcesz dyscypliny "najpierw test" |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | dowód w tej samej turze, gdy agent mówi, że skończył | brak wzmianki | Claude Code | chcesz też audytu starych sesji |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | linia "VERIFIED" w logu, najwyżej sprzed 5 minut | brak wzmianki | Claude Code | chcesz jednego krótkiego skryptu |

Turborepo, Nx i `jest --onlyChanged` przyspieszają testy, a CI odpowiada dopiero po pushu. test-gate działa wcześniej, w chwili gdy agent mówi "zrobione", i dobrze łączy się z nimi wszystkimi.

## Warto wiedzieć

- **Twój kod zostaje na Twoim komputerze.** Bez telemetrii i bez konta. Z sieci korzysta tylko `test-gate ci`: pyta API GitHuba, kto zatwierdził i jak chroniona jest gałąź, i dociąga brakującą historię z Twojego własnego repozytorium.
- **Co zapisuje:** `test-gate.config.json` i `.agent-logs/` w projekcie; notatki o sesji i klucz podpisu w `~/.test-gate/`; swoje hooki w ustawieniach agenta, chyba że używasz wtyczki; `.git/hooks/pre-push`, jeśli włączysz bramkę przed pushem.
- **To nie jest piaskownica.** Zatrzymuje skróty, nie agenta, który celowo chce ją złamać.
- **Check w CI jest tak mocny, jak ustawienia Twojego GitHuba.** Agent, który pracuje na Twoim koncie i z Twoimi prawami, może sam zatwierdzić, scalić albo zmienić ustawienia. [Daj mu osobne konto](docs/reference.pl.md#osobne-konto-dla-agenta). Dobrze ukryte osłabienie testu nadal musi wyłapać człowiek, który robi przegląd.
- **Jest tak dobre, jak Twoje testy.** Dowodzi, że przeszły na tym kodzie i że nikt ich po cichu nie zmienił. Czy w ogóle zauważają zmianę, powie Ci [zadanie w CI](#w-ci).
- **Dwie sesje w jednym folderze?** Gdy obie mają wtyczkę Claude Code, bramka nie zatrzymuje sesji za to, co zmieniła tylko ta druga, a komunikat mówi, czyje pliki zepsuły testy ([szczegóły](docs/reference.pl.md#jako-wtyczka-claude-code)). Testy nadal oceniają cały folder, więc osobny worktree gita dla każdej sesji to lepszy sposób. Innych agentów ani Twoich własnych zmian bramka nie rozróżnia.
- **W monorepo** otwórz sesję w folderze, który ma konfigurację. Otwarta wyżej niczego nie ocenia; Claude Code mówi o tym na starcie, jeśli folder jest repozytorium git.
- **Zmieniło się coś poza projektem** (baza, `node_modules`)? Użyj `--force`.

Wszystkie ustawienia, polecenia, formaty testów i granice: **[szczegóły](docs/reference.pl.md)**.

## Dla agentów

Wtyczka ma w sobie [Agent Skill](skills/coding-agent-test-gate/SKILL.md). Bez wtyczki skopiuj jego folder do `~/.claude/skills/`, `~/.cursor/skills/` albo `~/.agents/skills/` (Codex). Każdemu innemu agentowi dodaj do `CLAUDE.md` / `AGENTS.md`:

```markdown
## Weryfikacja
- Każdy test, lint i build uruchamiaj przez `test-gate <check>`. Jego linia JSON to werdykt.
- `cached: true` = ten kod był już zweryfikowany; nie uruchamiaj ponownie.
```

## Rozwój

```sh
npm test      # 764 testy, node:test, bez zależności
```

Znalazłeś lukę bezpieczeństwa? Zgłoś ją prywatnie: [SECURITY.md](SECURITY.md) (po angielsku).

Licencja MIT.
