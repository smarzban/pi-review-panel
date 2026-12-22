# Internals

Maintainer notes: how the package behaves and why, in more detail than `AGENTS.md` carries.
The user-facing reference is [configuration.md](configuration.md) and [cli.md](cli.md). When
code changes one of these behaviours, change the passage here in the same commit.

## What the package does

**pi-review-panel** runs multi-model code review as one command, `review-panel`, published from the
npm package `pi-review-panel` (`diagnose` / `suggest` / `review` / `verify` / `resume` /
`comment`, plus `call '<json>'`, `auth`, `models`, `extension` and `skill`). The package ships one agent-neutral skill,
`skills/review-panel`, which every coding agent (Claude Code, Codex, Grok, Pi, Antigravity) uses to run the
command. A run fans N reviewer *seats* — each an exact `provider/model` paired with a package-owned
lens — over one pinned snapshot, as isolated Pi SDK sessions inside the `review-panel` process that
have only their read-only role tools and can report findings only through their submit tool
(`submit_findings` for reviewers).
Each finding and verify seat's channel instruction ends with a package-owned writing rule
(`WRITING_RULE_FINDINGS`, `WRITING_RULE_VERIFICATION` in `src/seat/channel-profile.ts`): the
title is the problem, not the fix; evidence says what goes wrong first, in plain words; no
boilerplate. The submit tools refuse a title over 120 characters, evidence over 800 or a verify
explanation over 500 (`src/seat/text-limits.ts`), naming the limit, and the seat submits again.
Records are never checked against these limits, so an older record still reads.
Seat identity is owner authority: an outside-repository roster config
(`~/.pi-review-panel/config.json`, override `PI_REVIEW_PANEL_CONFIG`) selects exact `provider/model`
rows and package-owned lens prompts by name; the calling agent chooses only among declared names.
Runs record under `<repo>/.review-panel/runs/`, each seat as it settles. `resume` finishes an
interrupted review record, running only its unsettled seats at the recorded head, and refuses an
audit record left by an older version (the repository audit was removed). Review
signs `plan.json` and each seat file with `record-key` beside the owner config (never in
the repository); resume refuses an unsigned plan and re-runs an unsigned seat. A finished review
(first run or resume) and a finished verify also write `record.mac` just before `COMPLETE`: an
HMAC bound to the run id (the folder name), the kind and the plan's MAC, over the exact bytes the
run itself wrote to the files verify and comment read (kept on the record handle as written; the
folder is never re-read to sign). Verify and comment take a record only when that MAC and (for a
review) `plan.mac` check out with the owner's key, which they never create, the `.review-panel` and
`runs` folders are not symlinks, and the review's base and head are commits in this repository;
an unsigned, foreign, copied or pre-signing record is refused with "run a new review", before any
seat runs or post. They use only the bytes they authenticated (the close-out card and G-ids too).
Review and resume reply and post the findings the run stamped, never `findings.json` read back.
A review's groups live only in its signed `execution.json` (`grouping`); there is no
`groups.json` or `groups.mac` any more, and one left in an older record is never read.
Verify reads those trees and writes only its posting claims and signed markers into the review's
record (`round-<N>.claim`, `round-<N>.posted`, `closeout.claim-<g>`, `closeout.posted`). The output is a
presentation-only report: severity-ordered, seat-attributed, with seat failures tallied as lost
coverage. **The tool never judges.** There is no verdict, no agreement arithmetic, and no
review-derived semantic stop signal: agents judge, and the human is the merge gate.
One step may group findings: the grouping seat the owner names in config (`defaults.consolidator`)
reads the submitted findings and puts findings that describe the same defect in one group (`G-1`,
...). Grouping never drops, rewrites or re-rates a finding: each group keeps every member id, its
seat attribution, stated severity and evidence, and shows the highest severity a seat stated. Group
size is never shown as agreement or used to rank. A failed or invalid grouping leaves the ungrouped
list and is named as lost grouping.

Install with `npm install -g pi-review-panel` (puts `review-panel` on PATH), then
`review-panel skill install`, which symlinks the package's `skills/review-panel` into each agent's
skills folder (`$CLAUDE_CONFIG_DIR` or `~/.claude`, `$CODEX_HOME` or `~/.codex`, `$GROK_HOME` or
`~/.grok`, `$PI_CODING_AGENT_DIR` or `~/.pi/agent`, and `~/.gemini/config` for Antigravity (no variable
is known to move it, so none is honoured), each `/skills`). An agent counts only when its
home folder exists; `--agent` names agents and creates their skills folder; a `review-panel` entry
that is not this package's link is replaced only with `--force`, which requires `--agent`; Windows gets a copy with a version
stamp; `skill uninstall` removes only this package's link or copy (a stamped copy that holds a file the
package does not ship is left alone without `--force`); an old `pi-review` skill gets a
hint, never a delete. Pi's folder comes from the environment as launched, because `main.ts` pins
`PI_CODING_AGENT_DIR` for the SDK before any command runs. The `pi` manifest lists only `skills`,
so `pi install` still loads the skill, but the npm install is the supported path. A `call` object
may omit `repository`, or pass `/`, to use the current folder's Git top-level; `--repo` or an
explicit real path wins. `audit` (command or `call` action) is refused with a message that the
repository audit was removed, not as an unknown command. Review and verify post each round to the
one open PR whose head is the run's head, by default, as a new comment (`## Review panel · review`,
`## Review panel · verify N`). Verify rounds chain (see "Verify chain" below): each verify checks
only what is open after the latest one. A verify posts the close-out card
(`## Review panel · close-out`, once per review) only when asked with `--close-out`, and then only
when nothing is open after a verify with no lost seat; never automatically mid-way. The skill
passes `--close-out` on every verify it expects to leave nothing open; without it, such a verify's
reply names the `comment` command that posts the card now, at that head. The card is
presentation, not a verdict: the agents judge and the owner merges.
`--no-pr-comment` (`prComment: false` in a `call` object) turns posting off for a run, and owner config
`defaults.prComment: "ownerApproved"` makes every post need `--owner-approved`. A post that
cannot be made is one reply line, never a run failure.
`comment` stays the manual path: it posts or updates one PR card with `--owner-approved`
(passed once nothing is open, or when the owner stops the rounds with ids open), found later
by `isCloseoutCardFor` (`src/tool/closeout-post.ts`): author, heading `## Review panel · close-out`
(or the old `## Review panel`) and this review's marker, so it updates the card a `--close-out`
posted, and a later `--close-out` finds the card `comment` posted. Both paths render the one
heading. A review with no findings and no verify after it has
no card: its review comment ends `No findings · no close-out needed` (`NO_CLOSEOUT_NEEDED`; only when some seat voted, since a review where none did checked nothing), and
`comment` refuses it right after loading the chain, before any seat or post. It posts only to an open PR whose head is the commit
the card is about: the one `--pr` names, or the one open PR at that head. Both cards are built from the review and its whole verify chain (`comment` reads it
itself; a `verifyRunId` it is given must be the latest link) and list each id as “resolved in
verify N” (N the place in the chain of the link that resolved it, the same `verify N` its comment
posts as, whether or not it posted),
dismissed, low/advisory, or under `### Open (not resolved)` (still open in the chain; the first
verify places every finding, and `comment` with no verify refuses a high or medium it is not told
to dismiss): presentation only, never the word “fixed”, no “ready to
merge.” They show counts by severity and hide zero counts, `Review seats:` and `Verified by:` (the
seats that voted in each link, from signed verify records; a lost seat is not named there),
`Lost:` only when a seat was lost (verify seats marked `(verify)`), the base ref only when it is
not itself a commit id, the head as one short SHA, and links to the review and the last 10 verify
comments on the same PR when they can be found (author, first-line heading and marker as the
last line, at the `html_url` gh gave for that comment on this PR; a comment not found has no link
and never stops the post). Every agent's skill runs the `review-panel` command directly; it never
starts another agent session.

Setup needs no Pi install. `diagnoseReadiness` (`src/config/readiness.ts`) validates the owner config
whole and inspects every roster row for `diagnose`; `review`, `verify`, `resume`, and `comment`'s
final check pass their loaded `config` snapshot and `seatIds` so readiness inspects only the roster
rows that run needs (panel seats plus `consolidator` on `review`; remaining rebuildable unsettled
seats plus `consolidator` on `resume`; active verify, `--recheck`, and `--close-out` final-check
seats on `verify`; the single final-check seat on `comment`) and fails on any unknown `seatId`,
keeping unready unused roster entries from blocking a run. `auth providers` lists every provider of
the bundled SDK's model
runtime (built-ins and `models.json`) with its login kinds and `getProviderAuthStatus`, after one
availability pass. `models` loads one isolated runtime per group, through the seat's own
`createIsolatedServices` (no ambient resources, only the group's extension paths): the base
group with no extension, then each extension entry of each package installed in the agent
folder (one group per entry, so a roster row names only the entry that registered its
provider), then each `--extension` file. An extension group lists only the providers it registered itself, each row
carrying that group's paths as `extraExtensionPaths`; each group load is bounded at 30 s
(`READINESS_ROW_TIMEOUT_MS`), and a failed or hung group is a `Problems:` line, never a failed
command. Availability is `getAvailable(provider)` per provider: the SDK's static catalogs, `models.json`,
the cached remote catalog (`models-store.json`), and the provider's own check. `auth providers`
always uses `allowModelNetwork: false`. For `models`, the base group enables
`allowModelNetwork: true` bounded by `MODEL_CATALOG_REFRESH_TIMEOUT_MS` (5 s) so configured
built-in providers refresh their catalog from `pi.dev` into `<agentDir>/models-store.json` (4 h
TTL with ETag revalidation, respecting `PI_OFFLINE`; `--refresh` forces revalidation now;
extension groups stay offline). In `resolveSeatRuntime`, a known model resolves with no network
call; only a cache miss on a known provider runs a bounded forced `runtime.refresh` for that
provider (still respecting `PI_OFFLINE`) and re-checks `getModel`, so newly published models on
existing providers work without reinstalling the package. Tests set `PI_OFFLINE=1` in Vitest so
nothing reaches `pi.dev`.
`extension install | list | remove` drive the SDK's `DefaultPackageManager` (the code behind
`pi install`) on the agent folder: its working folder is the agent folder and project settings
are untrusted, and only `scope: "user"`, `origin: "package"` resources are listed, so nothing
from the folder the command runs in (a reviewed repository's `.pi/`) is read, installed or
loaded. Entry paths come from `resolve()` with every missing package skipped, never installed.
The package manager runs `git` and `npm` with inherited stdio, so their output reaches stdout:
`extension install` prints the entry paths last, and only `extension list` has `--json`. When
the agent folder is `~/.pi/agent`, install and remove change Pi's own `packages`, and the
output says so. Setup commands race the run's abort signal, so the first Ctrl-C ends them at
once, and after an abort the bin exits as soon as its output is written (Pi's package manager
gives no handle on its git or npm, so this is what stops it from recording a source after the
stop; the install's message reads `settings.json` to say whether it already had); the per-group timer stays referenced while it waits (an extension that awaits a promise
that never settles holds no handle, and an unreferenced timer would let Node end the process
with the top-level await unsettled). Install and remove set `GIT_TERMINAL_PROMPT=0`. `extension
install` refuses a source on what Pi's own package manager parses from it (`sourceProblem` over
`DefaultPackageManager.parseSource`, the parse `pi install` runs), before the package manager
runs, because Pi's generic Git parser keeps a scheme-less source's user info in the clone
folder's host segment and a query in its path, stores the source in `settings.json`, and git
prints the folder. Refused: a git source with user info other than the SSH user `git` (a password,
any user name on `http(s)://`, any other SSH user, an `@` in the parsed host), a `%` in the
host, any query or `#` on a git source (its ref included) or a ref that is not a plain name, an `npm:` source that is not a registry package (`npm:<name>[@<version, range or
tag>]` only; Pi splits `npm:https://tok@host/x.tgz` into the name `https://tok` and a version,
so the name is checked too), and a source with a scheme that Pi parses as a local path. Each refusal (and `absoluteSource`'s for an scp-style source without `git:` or an unusable `file:` URL) is a fixed message that repeats no part of the source: any part (user info, host, path, ref, npm name or version) can hold a token, and no redaction can tell which. `extension remove` runs `sourceProblem` too on a source that is neither recorded exactly nor the printed form of one, and answers with a fixed message without calling the package manager, whose progress would print it. Other printed text goes through `redactSecrets` (source strings only) and,
for a recorded source, `hideParts` with the credential parts of its parse (user info; for a source that is not a local path, everything after the first `?` and the first `#` of the source string, whichever parsed field holds it, plus the query and fragment of the parsed repo and path that Pi derives a clone URL and folder from); the package manager
gets the source as given.

Prompt files under `prompts/` have no trailing newline (tests assert that). Extra lenses fire when
their trigger matches: `tests` means thin or missing coverage including an untested production
handoff, not “zero test files”, and also any added, rewritten, or deleted test, which the lens
checks for tests that cannot fail, are flaky by construction, or are not worth keeping, and for
deleted tests that leave a contract unproven. The example config makes `tests` an owner default.
`contracts` means OpenAPI / proto / GraphQL, not app or TOML config. Review seats must name a concrete failure and an actual consumer.

## Grouping

Grouping (`src/run/grouping.ts`) only groups. With `defaults.consolidator` set and two or more
findings, one grouping seat runs after every reviewer settles, on the same snapshot with the
read-only tools and `submit_groups`, which refuses any submission that does not place every F-id
in exactly one group. It never drops, rewrites or re-rates a finding: the groups hold ids
only, every member keeps its F-id, seat, stated severity and evidence, and a group shows the
highest severity a seat stated. Groups are numbered `G-1`, … by that severity, then the lowest
member F-id; size never ranks and is never shown as agreement. A failed, invalid or timed-out
grouping keeps the flat list and adds `Lost: grouping (<roster id>, <class>)`. The grouping seat
is not a reviewer: it is never in `outcomes`, a vote count or lost reviewer coverage. G-ids in
`keptFindingIds`, `dismissed` and `lowAdvisory` expand to F-ids before any seat runs, only from
the grouping the review's signed `execution.json` records (the one its reply showed), and only
when it grouped every F-id once; no grouping step or a lost grouping refuses G-ids. Verify itself
sees F-ids. Resume always runs the grouping step again and rewrites `execution.json`.

## Verify chain

`src/run/verify-chain.ts`. `verify --prior-run-id` names the review (first verify only) or the
latest verify of it. Each verify record's signed `meta.json` keeps `priorRunId` as the review
(so the round numbering, claims, markers and older readers are unchanged) and adds
`previousRunId` (the record it chained from; the review for link 1) and `link` (1-based); its
signed `verification.json` adds `dismissed` (with reasons) and `lowAdvisory`. `loadVerifyChain`
reads every complete verify record of the review signed with the owner's key and links them from
the review: one child per record, places 1, 2, …; a fork (see the claim below), a gap (a link whose parent is not a
signed verify of this review) or a link out of place refuses the chain with "run a new review".
A verify record with neither field was written before chaining: its review is refused, by verify
and comment, with "run a new review". `loadChainPrior` refuses a prior that is the review once a
verify exists, or a verify that is not the tip, naming the tip. `chainState` walks the links:
dismissals and low/advisory first, then each kept id resolved (every voting seat that answered
said resolved, `resolvedIdsOf`, in a round that lost no seat) or open, then the link's regressions, open, with ids
`V<link>-R<n>` numbered across its voting seats in order (`regressionsOf`; `runVerify` stamps the
same ids into the record). A resolved, dismissed or low/advisory id is not judged again. A verify (not the final check)
that keeps no ids when nothing was open and nothing was left to place returns `nothingOpen`, and
its headline says so instead of `no kept ids` when at least one seat voted. Omitted kept ids (`defaultKeptIds`) are every open id on a chained verify and none on the first verify of a review with no findings; the first verify of a review with findings refuses without them. The diff
base is the prior link's head, checked to be a commit here. The undo guard passes every resolved
id to the seat (`undoableIds`, by closure like `expectedIds`, and in the replay spec); its title,
file and the verifier's note go only in the data appendix through `inertLine` with caps, and a
regression's `undoes` must be one of those ids. No forks: after `reserve` and before any seat,
`runVerify` takes `claimChain` (`src/tool/round-claim.ts`) on `chain-<previousRunId>.claim-<g>`
in the review's record (`wx`), then runs `loadChainPrior` again so a verify that finished in
between is named as the latest; a live claim refuses naming its holder after the same re-read.
The holder rewrites its `claimedAt` every 15 s (`refresh`, only while the file is still its own)
and releases the claim in a `finally`, signed or not. Staleness is the posting-claim rule (65 s,
or this host's pid gone); a stale generation stays and the next is tried (at most 100), so a
crash never ends the chain. A verify paused for over 65 s (a sleeping laptop, a stopped process)
has a claim that looks stale, so a second verify can claim the next generation; just before
`sealRecord`, `assertStillTip` reads the chain again and refuses to sign unless `previousRunId`
is still the tip, naming the verify that chained from it, so the paused run is lost and the
chain goes on. The fork refusal in `loadVerifyChain` stays as a backstop for the one window
left: two verifies that both pass that check before either signs. `comment` reads no claim; it
takes one only through the final check it runs, and a live one refuses it with the holder named.

`verify --recheck <lenses>` (`RunVerifyInput.recheck`) adds review-lens seats to a round:
`planRecheckSeats` plans them from the owner's defaults only (holistic on every `config.defaults.seats`
row, a specialist via `resolveLensSeatPlan` over `config.defaults.lensSeats` — by lens name,
`"default"`, or array — when set or else the first `SPECIALIST_SEAT_CAP` default seats, as
`resolvePanel` does; holistic only when named; never the caller's `seats`), before the claim. They run through `scheduleSeats` with the
findings profile (`submit_findings`), concurrently with the verify loop, on the same snapshot,
with `baseRef` the round's diff base, the package-owned `buildRecheckScope` note and
`buildRecheckFindingData` (every id in the chain state, with this round's dismissals and
low/advisory applied, through `inertLine` with caps) as the data appendix; both settle before
the snapshot is released. `verification.json` gains `recheck: { lenses, outcomes }` (each
`SeatOutcomeFacts`, with replay and lifecycle) only when asked, so a verify without it writes the
same bytes. `recheckOf` derives the findings and their ids `V<link>-F<k>` from the signed
outcomes' order (voting seats in planned order, then rows), as `regressionsOf` does, and
`runVerify` stamps the same ids; `chainWithOwn` in `round-post.ts` rebuilds the link from the same
shape. `chainState` adds them after the link's regressions, open, with their stated severity, so
`judgeRound`, `defaultKeptIds`, the undo guard and the card treat them as any id. Recheck seats
are kept apart from `outcomes`: a lost one is not a lost verify seat (`ChainLink.lost`, which
empties `resolved`), but it is named on `Lost:`, on the card as `(recheck)`
(`CloseoutVerifyRound.recheckLost`), and in `closeoutBlocker`, so it blocks `--close-out` for
that round. The comment's `**Recheck (<lenses>):** nothing new` names only lenses that had a
voting seat and appends the lost seats by lens (`nothing new (1 tests seat lost)`, from
`recheckView`); with none voting, it says every recheck seat was lost. Not grouped: G-ids expand only from
the review's signed `execution.json`, and a per-round grouping would need its own id space in
every id argument. The final check refuses `recheck`. Resume still refuses a verify run: an
interrupted verify is never signed, so a new verify from the same tip runs every seat again.

The verify comment's first line is the range, the open ids and the regression count. A table
gives each checked id what the seats said. `### Not resolved` lists each kept id that a voting seat
did not call resolved (or no seat answered), with the first such seat's evidence
(`VerifyFacts.openEvidence`) as a quote; a resolved id has its table row only. Then
`### Dismissed`, the folded low/advisory list, regressions and the recheck. The vote count, as
`N/M voted` or with a recheck `verify N/M · recheck N/M` (`votedCountLine`), so a lost recheck
seat is never hidden behind the verify count, closes the comment in small text with the seats.

A verify's `scopingNote` goes to its seats in the scope note and back on `RunVerifyResult`
(never on the final check), and the verify comment shows it under the range as
`**This round:**` through `githubSafe` (one line, `EVIDENCE_CHARS`). It is not in the signed
record: verify has no resume, and the comment is posted by the run that took the note.

The final check (S-6) is `runVerify` with `final: true`, from the tip at the tip's head: base is
the review head, no kept ids, `undoableIds` = every resolved id, one seat
(`planVerifySeats(config).slice(0, 1)`, never the caller's), the package-owned
`buildFinalCheckScope` note, and `final: true` in the signed meta (`ChainLink.final`).
`chainState` needs no new transition: its regressions are open, and resolved ids keep their
round. `verify --close-out` runs it inside `postVerifyRound`, through `facts.finalCheck`, after
every refusal that costs no seat; a regression or a lost seat posts the final round and blocks
the card, a clean one posts no round and the card is built and claimed after it (its marker names
the final check; the card's links still use the round's own comment URL). `commentAction`
builds the card once first (its refusals), then runs it when `finalCheckDue` (something resolved,
and the tip is not a final check that lost no seat), reloads the chain, and rebuilds the card.
With ids open before the check it only reports; with none open, a lost seat or anything open
after it refuses the card (the owner approved a card with nothing open), naming the step that
goes on: run `comment` again (it checks again after a lost seat, and posts the card with the ids
open after a finding) or verify a fix from the final link. Before the check, `findCloseoutPr`
(the same lookup `postCloseoutComment` makes, a dependency so tests script it) finds the PR the
card would post to; no PR refuses before any seat or link, and the card then posts to that PR.
A post that still fails after the check (the PR closed or moved in between) names the final
check as the latest verify. The card shows `**Final check:** verify N` when its last round is final (or that
it lost its seat), and leaves that round out of the round count.

## Posted text

Review and verify post each round to the open PR by default, always as a new comment that is
never edited or deleted; resume never posts. A verify posts the close-out only with
`closeOut` (`--close-out`), after a verify with no lost seat, every voting seat marking every id
it checked resolved, no regressions, and nothing open in the chain after it.
An explicit `pr` must be open with the run's head as its head.
Every posted body (review, verify, the close-out and the manual `comment` card) goes
through `src/tool/posted-text.ts`: seat text, record fields and refs are one line of plain
text with only what can form Markdown or HTML backslash-escaped (`\` `` ` `` `*` `_` `[` `]` `<`
`>` `|` `~` `&`, `!` before `[`, and at the start of the text `#`, `-`, `+`, `=` and the `.` or
`)` of a list number; `&` stays escaped so no entity decodes into `@`, `#` or `://`), a
zero-width joiner after every `@`, `＠` and `#`, in `GH-123` and in `://`, the dot of `www.`
backslash-escaped, and control, bidi and invisible characters replaced (an emoji keeps its
U+FE0F and in-sequence joiners); every `$` posts as `<span>$</span>`, because GitHub runs
math (which can colour, hide or resize text) on `\$` and `&#36;` too, with a zero-width
joiner between adjacent dollar spans, because a paragraph of only `<span>$</span><span>$</span>
… <span>$</span><span>$</span>` still renders as display math; parentheses, braces,
quotes and dots stay plain. A text field is cut by code points before escaping and to at most
twice its length once escaped (`POSTED_TEXT_GROWTH`), never inside an escape or a dollar span,
so its posted size has a fixed cap. The only links the tool writes are the close-out card's
links to this PR's own comments (`postedLink`), whose URL must be exactly
`https://<host>/<owner>/<repo>/pull/<n>#issuecomment-<id>`. File
names and ids are code spans with a fence longer than any backtick run inside, with nothing
escaped or joined in them, and a value with nothing visible renders as `(empty)`. The caller's verify `scopingNote` posts like seat text, as one quoted line
after `> **This round:**`; the review comment's `No findings · no close-out needed` is the
tool's own line. Labels the
tool writes are bold (`**Lost:**`, `**F-1 [high]**`); seat text never is. No run id appears in
visible text: each body ends with one hidden `<!-- review-panel review=<id> verify=<id> -->`
marker holding only ids of the run-id character set (an id with `--`, from a base ref such as
`HEAD^`, is safe: the marker is its own HTML block, which only `-->` ends), and the close-out
duplicate check (and `comment`'s lookup) matches author, first-line heading (`## Review panel ·
close-out`, or the old `## Review panel`) and that exact marker as the last non-empty line, or,
for a card posted before the marker, ``Review `<id>` `` on line 2.
Layout the tool writes around that text: a findings or results table (a table's header
goes with its first row, so a cut never leaves it alone; a code span in a cell goes through
`postedCellCode`, which escapes `|`, because GitHub splits a row at every unescaped pipe, a code
span's included; posted text already escapes `|`); a reason as a `> ` quote line right under its id
line, each entry after a blank line; evidence after a blank line inside
`<details><summary>Evidence</summary>` … `</details>`; a folded low/advisory list, always one
row and the verify comment's last section, because a toggle cut in half would swallow the rest
of the body and a cut should drop it before any regression; a group's cut line as its own list
item after a blank line, so it closes the last member's toggle; and `<sub>` small text holding
only tool text and owner-config names, those escaped like seat text (`postedSeatsLine`). Each seat
field stays one line of posted text, so none of it can open or close these blocks.
Bodies are cut by rows in order (`fitCommentBody`): a group that does not fit whole posts its
header, first member and a cut line, later rows are still tried, and what is left then goes to
that group's further members; a plain row, or a group that cannot fit even its first member,
ends the list, so the cut rows are always the last ones.
Bodies are capped under 65,536 characters and sent to `gh` on stdin; `gh` runs asynchronously
within one deadline per round, and an interrupt kills it.

## Posting claims and markers

Posting claims (`src/tool/round-claim.ts`) are fresh exclusive creates (`wx`) in the review's
run record, and nothing else: no claim is ever taken over, renamed or put back. A verify claims
`round-<N>.claim`, checks `round-<N>.posted` again after the create, and on a post writes
`round-<N>.posted` (`wx`) and then deletes its claim. N is the verify's chain link, never chosen
by the claim: the claim and the marker only stop a second post of that round. A stale claim
(older than the round deadline plus 5 s, or made on this host by a process that is gone) stays
where it is and leaves that round unposted, and the reply says so; nothing re-posts a finished
verify's round (a POST `gh` reports as
failed after GitHub accepted it gives its claim back; that repeat is set aside). The
close-out uses `closeout.claim-1`, `-2`, … (at most five): a stale generation sends the verify
to the PR's comments, then to the next generation; only a generation's creator posts, and a
posted card writes `closeout.posted` (`wx`), which stops every later verify. A creator that finds
this review's card already on the PR (`closeoutCardOf`, by `isCloseoutCardFor`: `comment`'s card,
or one whose marker a crash lost) PATCHes that comment with the current card under its claim
instead of posting, then writes `closeout.posted` (`PR close-out: updated on #N`); a stale
generation that finds the card still only writes `closeout.posted`, with no claim to edit under. Every posted marker
(`round-<N>.posted`, `closeout.posted`) holds a MAC from the owner's record key over the
record's run id, the marker's file name and the verify that wrote it; an unsigned or copied
marker, or one signed for another verify, is no marker for this verify, and the verify that
posts replaces it. Claims are not signed: a planted claim can stop a post, as can five planted
stale-looking close-out claims (`comment` still works; never forge one or post a second card),
and deleting a genuine `round-<N>.posted` changes nothing, because a verify posts its round only
during its own run; these are documented limits. The close-out posts
at most once per review, with two exceptions set aside: a crash between GitHub accepting the
card and `closeout.posted` being written (the PR-comment check catches it), and a live verify
whose claim looks stale to another (paused over 65 s mid-post, a clock over 65 s behind, or a
container sharing this hostname), which can post a second card.

## Pi behaviours this repo depends on

Verified against the bundled 1.11.0 SDK.

- A system-prompt value that exists as a file is READ as that file, both from the CLI flag and
  from the SDK loader's `systemPrompt` option, and the loader appends `APPEND_SYSTEM.md` from
  `<cwd>/.pi/` and from the agent folder. A seat's cwd is the reviewed snapshot, so
  `src/seat/sdk-session.ts` sets `systemPromptOverride` and `appendSystemPromptOverride`: the
  seat's system prompt is the literal role text from `src/seat/channel-profile.ts` and nothing
  else. Keep both overrides.
- Built-in path args are normalized before use (on Windows only the MSYS `/c/...`, WSL `/mnt/c/...`
  and Cygwin `/cygdrive/c/...` to `C:\...` drive rewrite, then `~` expand and `file://` decode),
  and the session cwd gets the same rewrite. Guards must apply the same normalization in the same
  order.
- `read`, `grep`, `find` and `ls` all resolve paths through `readCandidates` + `findExisting`
  (`lstat`, `dist/core/tools/path-utils.js`): as-written spelling variants (AM/PM narrow space,
  NFD, curly apostrophe, NFD + curly apostrophe) first, then those of the path with Unicode spaces
  folded to plain spaces, varying only the given spelling (and decoded `file://` pathname
  segments), never the worktree or home prefix. The confinement guard models the same ordered
  lookup across all four tools and follows dangling symlinks via `lstat` + `readlink`.
- `ModelRuntime` wraps built-in providers (except `radius`) with `withRemoteCatalog` /
  `withPersonalizedCatalog` (`dist/core/remote-catalog-provider.js`), fetching catalogs from
  `https://pi.dev/api/models/providers/<id>` compatible with `<= VERSION` for configured providers,
  caching them in `<agentDir>/models-store.json` (4 h TTL, ETag) and disabling network when
  `PI_OFFLINE` is set.
- Tool args are coerced then validated BEFORE `execute`. Declare a permissive envelope and validate
  inside `execute`.
- A tool signals an error by THROWING, or by returning a result with `isError: true` from
  `execute` (1.5.2+ honors that; 0.84.1 ignored it there, though an after-tool hook could set it).
  This repo's tools throw.
- An extension `tool_call` handler can veto with `{ block: true, reason }`.
- Model patterns resolve across providers. Always pin the exact provider id plus an exact model
  id (`--provider` and `--model` on the CLI; seats resolve both by exact id through the runtime).
- The tarball ships through a narrow `files` allowlist. Internal artifacts never enter it.
- A `pi` manifest that lists only `skills` is a complete resource manifest: Pi loads those skills
  and no extension (`dist/core/package-manager.js`, `hasManifestResourceFields` and
  `addManifestEntries`).
- `DefaultPackageManager` installs a `git:` source into `<agentDir>/git/<host>/<path>` (then
  `npm install` there when it has a `package.json`), an `npm:` source into
  `<agentDir>/npm/node_modules/<name>`, and records a local folder (not copied) relative to the
  agent folder in `settings.json` `packages`. A source given to it is resolved against its own
  `cwd`, so `extension remove` passes a source exactly as `settings.json` records it, with the
  agent folder as that `cwd`. `resolve(onMissing)` installs nothing when `onMissing` answers
  `"skip"` for user-scope sources. `git` and `npm` run with `stdio: "inherit"`
  (`takeOverStdout` is not exported).
- `DefaultPackageManager.parseSource` (not exported; reached on a manager built over an
  in-memory settings manager) trims after `git:`, falls back to a local path for anything its
  npm and git parsers reject (uppercase `HTTPS://`, `git+https://`, `github:`, some `git:` forms),
  splits a trailing `@ref` off `repo` (a `#ref` only for a hosted source such as github.com,
  which leaves the `#` in `repo`; elsewhere the `#` stays in `repo` and `path`, with no ref),
  and for a scheme-less non-hosted source builds
  `https://<rest>` with the user info and port in `host`.
- An extension path given to the resource loader as a `git:` or `npm:` source is a temporary
  package that is refreshed from the network on every load, so a roster row names the
  installed entry file, never a source.
- Pi's extension loader resolves an extension's `@earendil-works/pi-ai` import to the SDK's own
  copy, so a `.ts` extension installed outside any checkout loads with the bundled SDK alone
  (the installed-package smoke check proves it).
