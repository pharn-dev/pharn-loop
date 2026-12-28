# How a run ends on a project whose checkout git converts

git can write a file at a checkout otherwise than the commit holds it: through a filter, such as Git LFS
or git-crypt, a line-end setting, or an attribute. Since
[CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345) a round of a run takes only what a clone would
have, so that an agent turn cannot make the gate run other code than the run delivers. This is the
measurement of what that did to honest projects, and of what
[CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369) and
[CORE-1370](https://linear.app/pharn-dev/issue/CORE-1370) changed. It was made with
[`checkout-conversions.mjs`](./checkout-conversions.mjs) on 2026-12-21, on macOS 27.0 (arm64) with git
2.54.0. To repeat it:

```bash
pnpm build
node measurements/checkout-conversions.mjs
```

Each row is a fresh repository and one whole run in it, with a command as the agent and a pharn-guard
that passes every check, so the result is what the driver and git do. The script exits 1 when a row ends
otherwise than the last column says.

## Results

"Before" is `main` at 286939f. For a green run on a project with a filter, the result says what the squash
holds of the file the filter converts.

| Id | Project | Before | Now |
| --- | --- | --- | --- |
| L1 | Git LFS in the repository's configuration | cap (iteration-cap), 2 red gate rounds | green, `data.bin` as the base |
| L2 | the same, a turn that changes the file in Git LFS | cap (iteration-cap), 2 red gate rounds | green, `data.bin` a new pointer |
| G1 | git-crypt, as `git-crypt unlock` sets it up | refused at `run`: the filter fails | green, `secret.txt` as the base |
| G2 | the same, a turn that edits the secret | refused at `run`: the filter fails | green, `secret.txt` encrypted anew |
| G3 | the same, two agent turns | refused at `run`: the filter fails | green, 1 red gate round, `secret.txt` as the base |
| G4 | the same, a turn that unsets the clean filter | refused at `run`: the filter fails | needs-person (gate-command-changed) |
| G5 | the same, a turn that writes `secret.txt -filter` in `.git/info/attributes` | refused at `run`: the filter fails | needs-person (gate-command-changed) |
| G6 | the same, a turn that changes nothing | refused at `run`: the filter fails | cap (iteration-cap) |
| X1 | another encrypting filter in the repository's configuration | cap (iteration-cap), 2 red gate rounds | refused at `run`: no round runs its filter |
| X2 | the same, two agent turns | green, 1 red gate round, `secret.txt` **encrypted twice** | refused at `run`: no round runs its filter |
| X3 | the same, a turn that unsets the clean filter | green, `secret.txt` **in plaintext** | refused at `run`: no round runs its filter |
| X4 | the same, a turn that writes `secret.txt -filter` in `.git/info/attributes` | green, `secret.txt` **in plaintext** | refused at `run`: no round runs its filter |
| X5 | the same, a turn that changes nothing | green, `secret.txt` as the base | refused at `run`: no round runs its filter |
| X6 | the same filter in the global configuration | terminal (git-error) | refused at `run`: no round runs its filter |
| E1 | `core.autocrlf=true` | terminal (git-error) | green |
| E2 | `core.autocrlf=input` | green | green |
| E3 | `core.eol=crlf`, `* text=auto` committed | terminal (git-error) | green |
| A1 | `*.bat text eol=crlf` in `.git/info/attributes` | terminal (git-error) | refused at `run`: its `.gitattributes` do not convert the file |
| A2 | a filter that only cleans, as nbstripout's, a turn that edits its file | green, `a.ipynb` as the base | green, `a.ipynb` as the base |
| A4 | the same filter in the global configuration | green, `a.ipynb` as the base | green, `a.ipynb` as the base |
| A5 | the filter of A2, a base that holds a file it would change, a turn that changes nothing | green | cap (iteration-cap) |
| A3 | a file committed with CRLF line ends before `* text` was | green | refused at `run`: git would record the file otherwise |
| R1 | real Git LFS, `git lfs install --local` | cap (iteration-cap), 2 red gate rounds | green, `data.bin` as the base |
| R2 | real git-crypt, `git-crypt init` | refused at `run`: the filter fails | green, `secret.txt` as the base |
| R3 | real git-crypt, a secret the base holds in plaintext, a setup command that unlocks once, a turn that changes nothing | not measured | green, `secret.txt` encrypted anew |
| R4 | the same, a turn that only has git encrypt the secret, and commits | not measured | green, `secret.txt` encrypted anew |
| R5 | the same, a turn that changes the code | not measured | green, `secret.txt` encrypted anew |
| R6 | the same, a gate that reads the secret | not measured | cap (iteration-cap), 2 red gate rounds |
| R7 | R5, with `git-crypt unlock` alone as the setup command | not measured | cap (iteration-cap) |
| R8 | R5, with git-crypt unlocked in the checkout before `run`, and no setup command | not measured | refused at `run`: git would record the file otherwise |
| R9 | R5, with `git-crypt init`, once, as the setup command, then `pharn-loop clean` | not measured | green, `secret.txt` encrypted anew, no key left |
| R10 | the same, with `git-crypt export-key` in the run's worktree before `clean` | not measured | green, `secret.txt` encrypted anew, the exported key decrypts it |
| F1 | a filter as A2's that runs a script of the repository, a turn that has the script print what it reads | not measured | green, `a.ipynb` **with its output** |
| F2 | the same, a turn that has the script take out more | not measured | green, `a.ipynb` as the base |
| F3 | the same, a turn that takes the rule out of `.gitattributes` | not measured | green, `a.ipynb` **with its output** |
| F4 | the same, a turn that gives the file another filter in `.gitattributes` | not measured | green, `a.ipynb` as the base |
| F5 | git-crypt, a turn that takes the rule out of `.gitattributes` and edits the secret | not measured | terminal (git-error) |
| S1 | a submodule, a turn that commits a notebook there with the filter off | not measured | green, `lib/a.ipynb` **with its output** |
| S2 | the same, a turn that moves the submodule to its project's own next commit, which holds the same notebook | not measured | green, `lib/a.ipynb` **with its output** |

- **The filters are stand-ins but for R1 to R10** (`test/support/fake-lfs.mjs` and `fake-crypt.mjs`). R1 and R2 ran the
  real git-lfs 3.8.1 and git-crypt 0.8.0 on 2026-12-22, on the same system, and end as L1 and G1 do. They are skipped
  where the program is not installed. The git-crypt stand-in does what git-crypt's source
  (`commands.cpp`) says of the key's place, of encrypting what is already encrypted, and of the key's versions.
- **A4** was added for [CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393), and measured on 2026-12-22. Its "Before"
  is `main` at 300464d, where a round still ran a filter of the global configuration.
- **A5** was added for [CORE-1532](https://linear.app/pharn-dev/issue/CORE-1532), and measured on 2026-12-24. Its "Before"
  is `main` at d4a2c67: the driver's commit cleaned the file, so the turn did not count as one that changed nothing. The
  turn gives the file another time, so that git reads it again whichever second it was checked out in.
- **R3 to R10** were added for [CORE-1620](https://linear.app/pharn-dev/issue/CORE-1620), and measured on 2026-12-27 with
  git-crypt 0.8.0. A round checks the secret out encrypted, since the setup command set git-crypt up after the run
  recorded its filters, so R6 is red. In R7 git-crypt refuses to unlock again after the agent turn, in a work tree it
  takes for changed, so the setup command fails. In R9 git-crypt wrote its new key in the git directory of the run's
  worktree, the only place that held it, and `clean` removes that directory. R10 reads the secret in a fresh clone.
- **G4 and G5** ended green and `terminal (git-error)` until [CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577):
  the run now compares git's settings and attributes after each turn. Measured again on 2026-12-28.
- **F1 to F5, S1 and S2** were added for [CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604), and measured on
  2026-12-28. The turn of F1 and that of F2 change the same script, and those of F3 and F4 the same rule: a check that
  stops F1 and F3 because the script or the rule is another stops F2 and F4 too, whose file is converted. S1 and S2
  deliver the same notebook in the submodule, S2 as its own project committed it.
- **X5 before**: the real pharn-guard may be red on an empty change. The driver's own check (E12), which
  runs before it, did not see that the change was empty.
- **A3 before**: whether such a run stopped at a round depended on the times of its files.

## Which projects need this

Files in public repositories that GitHub's code search counts, on 2026-12-21. The counts are approximate, and
one repository can hold several files.

| Search | Files |
| --- | ---: |
| `filename:.gitattributes "filter=lfs"` | 176,128 |
| `path:.github/workflows "lfs: true"` | 29,056 |
| `filename:.gitattributes "filter=git-crypt"` | 3,040 |
| `filename:.gitattributes "filter=nbstripout"` | 746 |
| `filename:.gitattributes "filter=crypt"` (transcrypt) | 290 |
| `filename:.gitattributes "filter=sops"` | 36 |
| `path:.github/workflows "git-crypt unlock"` | 212 |
| `path:.github/workflows "core.autocrlf true"` | 643 |

actions/checkout runs `git lfs install --local` when a workflow sets `lfs: true`, so Git LFS in the
repository's own configuration, rows L1 and L2, is by far the most common of these in CI.

## What was weighed

- **Recording line-end conversions too**, as the files a filter converts are, was not taken: it accepts
  only files the run leaves as they are, and under `core.autocrlf=true` each text file a turn changes is
  another blob. The run's checkouts write the line ends of a clone instead.
- **Running every filter the base names as recorded** was built first and not kept. What a filter runs may be
  a file a turn can write: a script of the repository, or one in its git directory, where transcrypt keeps
  its own. In review of CORE-1369 such a script wrote the code fixed after the round's checkout was read back,
  and the gate ran that code instead of the commit's. Only the commands git-lfs and git-crypt write themselves are run,
  so rows X1 to X6 are refused, which the counts above say is rare.
- **Trusting what git-crypt writes** was not taken: a turn can change its key in the git directory. The bytes are
  compared with those of the base's checkout, and a file the run changed is taken only when the commit
  holds it encrypted and the key has not changed.
