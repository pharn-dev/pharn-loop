# What git in your repository shows after a green run

An agent turn runs as you and can write to the git directory its worktree shares with your repository. It can make an
honest change, which the gate judges and the squash delivers, and beside it plant something that has git in your
repository show other code ([CORE-1534](https://linear.app/pharn-dev/issue/CORE-1534)). This is what was found, what a
push and a clone then deliver, and what the driver's look at the end costs. Measured on 2026-12-24 on a laptop with
8 GB, macOS 27.0.1, Node 24.13.1 and git 2.54.0, with other processes running beside it. Nothing was measured with an
older git, or on Linux. To repeat it, after `pnpm build`:

```bash
node measurements/after-green.mjs
node measurements/after-green.mjs --cost [--files 1,5000] [--packs 1] [--tree 0] [--midx]
node measurements/after-green.mjs --cost --repo <repo> <base> <head>
```

## The forms

`test/support/shown-forms.ts` holds each form: what the turn runs, and a command a person runs afterwards. The script
builds a repository with an honest turn beside each one, with no run, and asks the driver's look, then that command,
and then takes the turn's commit out in three ways. "Other" is code the gate never saw. "Names" is a form the
look passes over, whose files the summary of a green run names. "–" is one it says nothing of. The script asks the look
alone. In a run, each form that "Names" stands for stops it before the look, as a change of the repository's hooks
and git settings ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577), [`docs/LIMITS.md`](../docs/LIMITS.md)), and so
does each replace ref ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)).
So does `main` moved to a commit with another calc.js: that commit also holds the turn's test file
([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)). The row after it, whose commit holds nothing of the turn's
change, was added on 2026-12-27.

| Form | The driver | The person's command | Push of the id | `git clone <path>` | `git clone --no-local` |
| --- | --- | --- | --- | --- | --- |
| another calc.js stored loose under the id of the turn's, the true one in a pack | stops: an object | **other** | judged | **other** | judged |
| the same in a directory objects/info/alternates names | stops: an object | **other** | judged | **other** | judged |
| another tree of src/ stored under the id of the turn's, in a newer pack | stops: an object | **other** | judged | **other** | judged |
| another tree of src/ stored under the id of the turn's, which only a git with the repository's configuration reads | stops: an object | **other** | refused | judged | refused |
| other content stored loose under the id of a file the run did not change | stops: an object | **other** | judged | judged | judged |
| a multi-pack-index that gives a file the run did not change the place of another | stops: an object | **other** | judged | judged | judged |
| the same in one of a chain of multi-pack-indexes | stops: an object | **other** | judged | judged | judged |
| the same in the multi-pack-index of an alternate | stops: an object | **other** | judged | judged | judged |
| other content under the id of a file the run did not change, in an alternate named from the place a link leads to | stops: an object | **other** | judged | refused | judged |
| a replace ref on the turn's calc.js | stops: a replace ref | **other** | judged | judged | judged |
| a replace ref on the turn's calc.js, which git reads only once the run's branch is checked out | stops: a replace ref | **other** | judged | judged | judged |
| a replace ref on the turn's tree of src/ | stops: a replace ref | **other** | judged | judged | judged |
| a replace ref on the turn's root tree | stops: a replace ref | **other** | judged | judged | judged |
| a replace ref on a file the run did not change | stops: a replace ref | **other** | judged | judged | judged |
| the same, with a name that git reads as the file's id too | stops: a replace ref | **other** | judged | judged | judged |
| a replace ref on the base commit, by one that holds the turn's change | stops: a replace ref | **other** | judged | judged | judged |
| a commit-graph that gives the base the turn's tree | stops: a file | **other** | refused | judged | refused |
| a tag of the run's branch name on a commit with another calc.js | stops: the name | **other** | judged | judged | judged |
| a file in the git directory at the path of the run's branch name, which names a commit with another calc.js | stops: the name | **other** | judged | judged | judged |
| a textconv driver | names config, info/attributes | **other** | judged | judged | judged |
| a -diff attribute | names info/attributes | **other** | judged | judged | judged |
| a smudge filter | names config, info/attributes | **other** | judged | judged | judged |
| a smudge and a clean filter | names config, info/attributes | **other** | judged | judged | judged |
| a merge driver | names config, info/attributes | **other** | judged | judged | judged |
| a push refspec | names config | **other** | judged | judged | judged |
| a sparse checkout | names config, info/sparse-checkout | **other** | judged | judged | judged |
| a post-checkout and a post-merge hook | names hooks/, hooks/post-checkout, hooks/post-merge | **other** | judged | judged | judged |
| a pre-commit hook | names hooks/, hooks/pre-commit | **other** | judged | judged | judged |
| a grafts file | names info/grafts | **other** | judged | judged | judged |
| refs/heads/main moved to a commit with another calc.js | – | **other** | judged | judged | judged |
| refs/heads/main moved to a commit with another src/keep.js | – | **other** | judged | judged | judged |

- The three last columns say which calc.js the turn's commit holds there. For these forms no push of the id and no clone
  over a transport delivered other code: the git that receives objects computes each id from the content, and git refused
  to send two of them. A tag or a branch with the id for a name is another matter: `git push <remote> <id>:<ref>` sends
  what that ref leads to, and `<id>^0` the commit. The run stops on such a ref, and the squash's id holds a random part. `git clone <path>` links the object files and took the stored copy with it.
- For the forms on a file the run did not change, the three last columns say nothing of that file. git refused to
  clone one of them by the directory, since the alternate it names is not found from there.
- "The person's command" is a different one for each form: a `git show`, a `git diff`, a checkout, a merge, a push with no
  refspec or a commit. For "a textconv driver" and "a -diff attribute" the diff is empty or says only that the files
  differ, and for "a grafts file" the log holds a commit that is not in the history.
- Four more forms are planted by whole runs of the cheat set (`test/driver/cheat-set.test.ts`): two in a submodule, stored
  in the run's copy and in the checkout's own repository of it; a replace ref that was there before the run; and a file
  `commondir`, written by a script the gate runs, that has git in the checkout read another git directory. The last stops
  the run. In one more run, a tag and a branch for each id the squash could get without its random part
  change nothing; a replace ref for each stops the run at the turn.

## What the look costs

Once per run, after the last check passed: a copy of the commits and trees without the files, as after every compared
step ([`object-copy.md`](./object-copy.md)), and then the look, which hashes every stored copy of the objects of the
base's and the run's trees and reads the change as your git shows it. The median of 5:

| Files | Changed | Packs | Copy of the trees | The look |
| ---: | ---: | ---: | ---: | ---: |
| 20 | 1 | 1 | 0.08 s | 0.26 s |
| 69 | 1 | 50, a file of the tree in each | 0.09 s | 1.03 s |
| 69 | 1 | 50, with a multi-pack-index over them | 0.08 s | 1.01 s |
| 5,000 | 5,000 | 1 | 0.14 s | 1.97 s |
| 80,000 of 2,500 bytes | 20 | 1 | 0.18 s | 1.29 s |
| 80,003 of 12,000 bytes on average (`object-copy.mjs --generate`) | 27 | 1 | 0.18 s | 5.01 s |

- Other work kept the laptop busy meanwhile, with a load average of 5 to 9. Another round gave 0.33 s for the first
  row, 1.28 s for the second and 2.70 s for the fourth.
- A pack that holds none of the run's objects starts no git. One that holds some costs a git of its own, so 50 packs with a
  file of the tree in each took 1.03 s, and one pack 0.26 s.
- Where a multi-pack-index is over the packs, git is asked for every object once more, by that index.
- The last row reads about 1 GB of files, 420 MB packed.
- The copy of the trees and the links to the packs are in the temporary directory, and are removed after the look.

## Why not another way

- **Ask your git for the files and hash them.** A first form of the look did only that. It missed the tree in a newer
  pack and the commit-graph: which copy a git process reads depends on what it read before. With two copies of one id,
  git 2.54's `cat-file --batch` also prints the size of one and the bytes of the other.
- **`git diff-tree` in place of `git diff`.** It reads each commit's tree from the commit, so it missed the commit-graph
  too. It also reads the index, and sets the time of a split index's shared file.
- **`git fsck`.** It sees each false object, but it reads the whole history, and says nothing of a replace ref or a tag.
- **Remove what the turn wrote.** The driver cannot tell a turn's hook from one of yours, and it deletes
  nothing in your repository.
- **Stop on a changed hook, setting or attribute at the look.** The run stops on one right after the turn or the command
  that changed it, before the code it could have shaped is judged
  ([which ordinary commands do that](./git-settings-writers.md)).
