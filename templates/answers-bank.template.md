# Answers Bank — template

<!--
  This is the SHAPE documentation for data/answers-bank.md (user layer).
  The real file lives at data/answers-bank.md and is created by:
      node answers-bank.mjs --answer --question "..." --ans "..."
  or seeded from your existing reports:
      node answers-bank.mjs --import-reports

  Hand edits are valid: ids in the headings are derived from the question
  text, and an entry written without its [id] self-heals on the next machine
  write. What a hand edit must keep is the field grammar below — anything the
  parser cannot read is REPORTED (never silently kept) by
  `node answers-bank.mjs --list`.
-->

## Answered

<!--
  One entry per question. The id is sha1(canonical key)[:10] — spellings that
  mean the same question ("Email" and "Your email address") share one id via
  the engine's alias table; questions that differ (US vs Canada work
  authorization) do not.

  - **Answer:**     the form-fillable answer, exactly as it should be typed.
  - **Detail:**     optional nuance shown beside the answer at review time.
  - **Category:**   identity | contact | location | availability | languages |
                    work_authorization | compensation | eeo | motivation | other
  - **Sensitive:**  yes → the value is prefilled but ALWAYS needs your tick,
                    whatever Auto-fill says. Keep yes for visa, salary, EEO.
  - **Auto-fill:**   yes → benign answers arrive pre-ticked in the extension
                    panel (you can still untick). no → drafted/reviewed per form.
  - **Provenance:** who stated it. "user-stated <date>" outranks everything;
                    derived writes (report imports, planner drafts) can never
                    overwrite it — they only add the new spelling below.
  - **Also seen as:** other raw spellings that resolved to this entry.
  - **Seen in:**    how many forms asked it, and where last.
-->

### [a1b2c3d4e5] What is your preferred editor?
- **Answer:** nvim
- **Category:** other
- **Sensitive:** no
- **Auto-fill:** yes
- **Provenance:** user-stated 2026-11-28
- **Updated:** 2026-11-28
- **Also seen as:** "Which editor do you use?"
- **Seen in:** 3 forms · last 2026-12-04 · greenhouse form

## Pending

<!--
  Questions a form asked that the bank could not answer — sensitive ones,
  or required ones the planner had to draft blind. This list is the queue YOU
  drain, once per question:

      node answers-bank.mjs --pending
      node answers-bank.mjs --accept <id>            # the suggestion was right
      node answers-bank.mjs --resolve <id> --ans "..."   # your own wording
      node answers-bank.mjs --discard <id>          # not worth tracking

  Sensitive suggestions (visa, salary, EEO) are drafts for you to accept or
  edit — never auto-applied. Accepting keeps the entry sensitive: it will be
  prefilled for review on every form, and that tick stays yours.
-->

### [f6e5d4c3b2] What is your expected salary?
- **Category:** compensation
- **Sensitive:** yes
- **Detail:** monthly USD gross
- **Suggested draft:** ~$3,800 USD gross/month
- **Suggested provenance:** derived config/profile.yml · 2026-11-28
- **First seen:** 2026-11-28 · greenhouse form · required
